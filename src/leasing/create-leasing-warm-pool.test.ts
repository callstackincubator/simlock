import { describe, expect, it, vi } from "vitest";
import { CleanupReaper } from "../core/index.js";
import { DriverCrashError } from "../driver-api/index.js";
import { ProvisionFailedError } from "./errors/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { type LeaseProgress } from "../core/domain/index.js";
import { testConfig } from "../core/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import {
  gibibyte,
  request,
  androidRequest,
  config,
  createHarness,
  seedReady,
  flush,
  settledOrPending,
} from "./test-create-leasing.js";
import { businessEvent, eventPayload } from "../test-support/events.js";

describe("createLeasing warm pool", () => {
  const androidSpec = {
    physical: false,
    model: "Pixel 9",
    osVersion: "36",
    platform: "android",
  } as const;

  it("grants a ready Android device only while its driver reads it running: one that stopped behind its ready record is confirmed with no shutdown and handed out as a warm grant that costs no boot (#2112)", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      availableOsVersions: ["36"],
      clock,
      estimateMs: { boot: 20, provision: 10, reclaim: 34 },
      platform: "android",
    });
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 3, maxRunning: 3 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 3,
      },
    });
    const attached = await seedReady(harness, androidSpec);
    const detached = await seedReady(harness, androidSpec);
    // why: what the Android driver reads for an emulator adb no longer lists: the record stays `ready`, the driver reads it `stopped`.
    await driver.shutdown({
      address: "",
      deviceId: detached.driverDeviceId,
      driverData: detached.driverData,
    });
    const runStates = async () =>
      Object.fromEntries(
        (await driver.listManaged()).devices.map((device) => [device.deviceId, device.runState]),
      );
    expect(await runStates()).toEqual({
      [attached.driverDeviceId]: "running",
      [detached.driverDeviceId]: "stopped",
    });

    const callsBefore = driver.calls.length;

    const first = await harness.engine.request(androidRequest, { ownerId: "a", requesterId: "a" });
    const second = await harness.engine.request(androidRequest, { ownerId: "b", requesterId: "b" });

    const after = await runStates();
    expect([first, second].map((grant) => after[grant.device.driverDeviceId])).toEqual([
      "running",
      "running",
    ]);
    const calls = driver.calls.slice(callsBefore);
    expect(calls.filter((call) => call.operation === "shutdown")).toEqual([]);
    expect(
      calls
        .filter((call) => call.operation === "makeReady")
        .map((call) => (call.arguments[1] as { readonly purpose: string }).purpose),
    ).toEqual(["confirm", "confirm"]);
    expect(
      harness.bus
        .replay()
        .filter((event) => event.event === "lease.granted")
        .map((event) => (event.payload as { readonly source: string }).source),
    ).toEqual(["warm", "warm"]);
    expect(first.timing).toEqual({
      estimatedBootMs: 0,
      estimatedProvisionMs: 0,
      estimatedReadyMs: 0,
      estimatedReclaimMs: 34,
    });
  });

  it("destroys every ready Android device that does not answer its confirmation before the grant, however many, and grants the request another device (#2112)", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["36"],
      clock: new FakeClock(1_000),
      platform: "android",
    });
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 4, maxRunning: 4 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 4,
      },
    });
    const dead = [await seedReady(harness, androidSpec), await seedReady(harness, androidSpec)];
    // why: the first two `makeReady` calls were the seeds' own boots; the next two are the grant's confirmations.
    const noAnswer = new DriverCrashError("the emulator does not answer");
    driver.failOn("makeReady", 3, noAnswer);
    driver.failOn("makeReady", 4, noAnswer);

    const grant = await harness.engine.request(androidRequest, { ownerId: "a", requesterId: "a" });

    expect(dead.map((device) => device.driverDeviceId)).not.toContain(grant.device.driverDeviceId);
    const destroyed = driver.calls
      .filter((call) => call.operation === "destroy")
      .map((call) => (call.arguments[0] as { readonly deviceId: string }).deviceId);
    expect(destroyed.toSorted()).toEqual(dead.map((device) => device.driverDeviceId).toSorted());
  });

  it("logs a ready device that fails before its grant by what was done to it: a confirmation that gets no answer or loses its device names no reboot, and a reboot for an except list does (#2349)", async () => {
    const slim = { ...request, mode: "slim", except: ["store"] } as const;
    const slimSpec = { ...request, mode: "slim", physical: false } as const;
    const warningsOf = async (ask: "android" | "ios", fault: "no-answer" | "gone") => {
      const sink = new MemoryLogSink();
      const clock = new FakeClock(1_000);
      const driver = new FakeDriver(
        ask === "android"
          ? { availableOsVersions: ["36"], clock, platform: "android" }
          : {
              availableOsVersions: ["26.5"],
              clock,
              platform: "ios",
              slimmableOsVersions: ["26.5"],
            },
      );
      const harness = await createHarness({
        driver,
        iosModes: ["full", "slim"],
        limits: {
          android: { maxDevices: 2, maxRunning: 2 },
          ios: { maxDevices: 2, maxRunning: 2 },
          maxRunning: 2,
        },
        logger: new JsonLinesLogger({ clock, sink }),
      });
      const warm =
        ask === "android"
          ? await seedReady(harness, androidSpec)
          : await seedReady(harness, slimSpec, "slim");
      const before = driver.calls.length;
      const makeReady = driver.makeReady.bind(driver);
      vi.spyOn(driver, "makeReady").mockImplementationOnce(async (device, options) => {
        if (fault === "no-answer") throw new DriverCrashError("the device does not answer");
        await harness.registry.markDeviceMissing(warm.id, "doctor");
        return makeReady(device, options);
      });
      await harness.engine.request(ask === "android" ? androidRequest : slim, {
        ownerId: "a",
        requesterId: "a",
      });
      return {
        // why: a reboot starts with a shutdown, so the count says which of the two ran.
        shutdowns: driver.calls.slice(before).filter((call) => call.operation === "shutdown")
          .length,
        warnings: sink.records
          .filter((record) => record.level === "warn")
          .map(({ fields, message }) => ({
            error: String(fields?.error).replace(warm.id, "<warm>"),
            message,
            step: fields?.step,
          })),
      };
    };

    expect({
      confirmGone: await warningsOf("android", "gone"),
      confirmNoAnswer: await warningsOf("android", "no-answer"),
      rebootGone: await warningsOf("ios", "gone"),
      rebootNoAnswer: await warningsOf("ios", "no-answer"),
    }).toEqual({
      confirmGone: {
        shutdowns: 0,
        warnings: [
          {
            error: "Error: Confirmation target is no longer safe: <warm>",
            message: "confirming a warm device for a waiter failed",
            step: "confirm",
          },
        ],
      },
      confirmNoAnswer: {
        shutdowns: 0,
        warnings: [
          {
            error: "DriverCrashError: the device does not answer",
            message: "confirming a warm device for a waiter failed",
            step: "confirm",
          },
        ],
      },
      rebootGone: {
        shutdowns: 1,
        warnings: [
          {
            error: "Error: Reboot target is no longer safe: <warm>",
            message: "rebooting a warm device for a waiter failed",
            step: "reboot",
          },
        ],
      },
      rebootNoAnswer: {
        shutdowns: 1,
        warnings: [
          {
            error: "DriverCrashError: the device does not answer",
            message: "rebooting a warm device for a waiter failed",
            step: "reboot",
          },
        ],
      },
    });
  });

  it("reports no booting stage for confirming a ready Android device: a request granted the warm one hears none, and one whose ready device does not answer hears only the boot of the device created for it (#2334)", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["36"],
      clock: new FakeClock(1_000),
      estimateMs: { boot: 20, provision: 10, reclaim: 34 },
      platform: "android",
    });
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 3, maxRunning: 3 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 3,
      },
    });
    const leaseHearing = async (requesterId: string) => {
      const heard: LeaseProgress[] = [];
      const grant = await harness.engine.request(androidRequest, {
        onProgress: (update) => heard.push(update),
        ownerId: requesterId,
        requesterId,
      });
      return { deviceId: grant.device.id, heard };
    };

    const alive = await seedReady(harness, androidSpec);
    const warm = await leaseHearing("a");
    const dead = await seedReady(harness, androidSpec);
    // why: the first three `makeReady` calls were the two seeds' own boots and the first grant's confirmation; the fourth is the second request's confirmation.
    driver.failOn("makeReady", 4, new DriverCrashError("the emulator does not answer"));
    const created = await leaseHearing("b");

    expect(
      driver.calls
        .filter((call) => call.operation === "makeReady")
        .map((call) => (call.arguments[1] as { readonly purpose: string }).purpose),
    ).toEqual(["prepare", "confirm", "prepare", "confirm", "prepare"]);
    expect(warm.deviceId).toBe(alive.id);
    expect(created.deviceId).not.toBe(dead.id);
    expect(
      harness.bus
        .replay()
        .filter((event) => event.event === "lease.granted")
        .map((event) => (event.payload as { readonly source: string }).source),
    ).toEqual(["warm", "provisioned"]);
    expect({
      created: created.heard.filter((update) => update.stage === "booting"),
      warm: warm.heard.filter((update) => update.stage === "booting"),
    }).toEqual({ created: [{ etaMs: 20, stage: "booting" }], warm: [] });
  });

  it("ends a confirmation that leaves its device ready and unretired with PROVISION_FAILED, as a reboot does, instead of confirming it forever (#2112)", async () => {
    const harness = await createHarness({
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 1,
      },
      driver: new FakeDriver({
        availableOsVersions: ["36"],
        clock: new FakeClock(1_000),
        platform: "android",
      }),
    });
    await seedReady(harness, androidSpec);
    const record = vi
      .spyOn(harness.registry, "recordRebootedDevice")
      .mockRejectedValue(new Error("state.db is read-only"));

    await expect(
      harness.engine.request(androidRequest, { ownerId: "a", requesterId: "a" }),
    ).rejects.toBeInstanceOf(ProvisionFailedError);

    expect(record).toHaveBeenCalledTimes(2);
  });

  it("shuts down one of three ready devices with initiator warm-pool after daemon.started when maxRunning is 2", async () => {
    const harness = await createHarness({
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 3, maxRunning: 2 },
        maxRunning: 2,
      },
    });
    await seedReady(harness);
    await seedReady(harness);
    await seedReady(harness);

    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await harness.engine.settle();

    const states = harness.registry.snapshot.devices.map((item) => item.state);
    expect(states.filter((state) => state === "ready")).toHaveLength(2);
    expect(states.filter((state) => state === "shutdown")).toHaveLength(1);
    const shutdowns = harness.bus.replay().filter((event) => event.event === "device.shutdown");
    expect(shutdowns).toHaveLength(1);
    expect(shutdowns[0]).toMatchObject({ payload: { initiator: "warm-pool" } });
  });

  it("logs a warm pool shutdown that fails under the warm pool's own module and leaves the device ready", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
    });
    driver.failOn("shutdown", 1, new DriverCrashError("cannot stop it"));
    const sink = new MemoryLogSink();
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 2, maxRunning: 1 },
        maxRunning: 1,
      },
      logger: new JsonLinesLogger({ clock: new FakeClock(1_000), sink }),
    });
    await seedReady(harness);
    await seedReady(harness);

    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await harness.engine.settle();

    expect(sink.records.filter((record) => record.level === "warn")).toMatchObject([
      { fields: { step: "shutdown" }, module: expect.stringContaining("warm-pool") },
    ]);
    expect(harness.registry.snapshot.devices.map((item) => item.state)).toEqual(["ready", "ready"]);
  });

  it("a nuke that deletes devices is not undone by the warm pool booting a released device back", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
    });
    const harness = await createHarness({ driver });
    await harness.engine.request(request, { ownerId: "held", requesterId: "held" });

    await harness.engine.nuke(true);
    await harness.engine.settle();

    expect(harness.registry.snapshot.devices).toMatchObject([{ state: "deleted" }]);
    expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1);
  });

  it("triggers no pool pass from a fact before daemon.started, and ends with one of two ready devices shut down at one running slot", async () => {
    const harness = await createHarness({
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 3, maxRunning: 1 },
        maxRunning: 1,
      },
    });
    await seedReady(harness);
    await seedReady(harness);

    harness.bus.emit(
      "device.deleted",
      eventPayload("device.deleted", { deviceId: "x", initiator: "lease-engine", physical: false }),
      "test",
    );
    await harness.engine.settle();
    expect(harness.registry.snapshot.devices.map((item) => item.state)).toEqual(["ready", "ready"]);

    await harness.engine.convergeRunningCapacity();
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await harness.engine.settle();

    expect(harness.registry.snapshot.devices.map((item) => item.state).sort()).toEqual([
      "ready",
      "shutdown",
    ]);
  });

  it("cancels the pool's tick when the engine is disposed", async () => {
    const harness = await createHarness();
    await harness.engine.convergeRunningCapacity();
    // why: the pool's tick and the seed settler's first check (ADR 0090); the daemon's stop cancels the settler's, dispose the pool's.
    expect(harness.clock.pendingTimerCount).toBe(2);

    harness.engine.dispose();

    expect(harness.clock.pendingTimerCount).toBe(1);
  });

  it("a nuke without --delete-devices leaves the released devices destroyed, not booted back by the pool", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
    });
    const harness = await createHarness({ driver });
    await harness.engine.convergeRunningCapacity();
    const held = await harness.engine.request(request, { ownerId: "a", requesterId: "a" });

    await harness.engine.nuke(false);
    await harness.engine.settle();
    // why: Still inside idle.shutdownAfterMs of the forced release, and a fact that triggers a pass.
    harness.bus.emit(
      "cleanup.executed",
      eventPayload("cleanup.executed", {
        action: "shutdown",
        reason: "test",
        ruleName: "test",
        target: held.device.id,
      }),
      "test",
    );
    await harness.engine.settle();

    expect(
      harness.registry.snapshot.devices.find((item) => item.id === held.device.id)?.state,
    ).toBe("deleted");
    expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1);
  });

  it("accepts a new request again once a nuke has finished", async () => {
    const harness = await createHarness();
    await harness.engine.request(request, { ownerId: "held", requesterId: "held" });

    await harness.engine.nuke(false);

    await expect(
      harness.engine.request(request, { ownerId: "after", requesterId: "after" }),
    ).resolves.toMatchObject({ lease: { requesterId: "after" } });
  });

  /**
   * why: a released virtual device is destroyed, never booted back, so the device the warm pool
   * boots is a shut-down one that never ended a lease, under a warm target of one.
   * Its boot is held on the clock, with room for a second device.
   */
  async function shutdownDeviceBooting(failBoot = false) {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      knownModels: ["iPhone 16"],
      availableOsVersions: ["26.5"],
      clock,
      latencyMs: { makeReady: 50 },
      platform: "ios",
    });
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 2, maxRunning: 2 },
        maxRunning: 2,
      },
      warmPool: {
        targets: [{ count: 1, model: "iPhone 16", osVersion: "26.5", platform: "ios" }],
      },
    });
    const seeding = seedReady(harness);
    await flush();
    clock.advance(50);
    const seeded = await seeding;
    await harness.registry.transitionDevice(
      seeded.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: seeded.id, initiator: "lease-engine" }),
    );
    if (failBoot) driver.failOn("makeReady", 2, new Error("boom"));
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await vi.waitFor(() =>
      expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(2),
    );
    return { clock, driver, seeded, harness };
  }

  it("a nuke waits for a warm pool boot already in flight, then deletes the device", async () => {
    const { clock, driver, harness } = await shutdownDeviceBooting();

    const nuking = harness.engine.nuke(true);
    await flush();
    clock.advance(50);
    await nuking;
    await harness.engine.settle();

    expect(harness.registry.snapshot.devices).toMatchObject([{ state: "deleted" }]);
    expect(driver.calls.filter((call) => call.operation === "destroy")).toHaveLength(1);
  });

  describe("a request for a device on its way", () => {
    it("a request arriving during a warm-pool boot that serves it is granted that device when the boot settles, without a device provisioned for it", async () => {
      const { clock, driver, seeded, harness } = await shutdownDeviceBooting();

      const second = harness.engine.request(request, { ownerId: "b", requesterId: "b" });
      await flush();
      expect(await settledOrPending(second)).toBe("still pending");
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(1);

      clock.advance(50);
      await flush();
      // why: The pool's kick after its boot woke the request: it is granted without another clock tick.
      expect(await settledOrPending(second)).not.toBe("still pending");
      const granted = await second;

      // why: the granted device leaves the warm target short, so the pool provisions a
      // replacement of its own; none was provisioned for the request, which got the booting one.
      expect(granted.device.id).toBe(seeded.id);
      expect(harness.bus.replay().filter((event) => event.event === "device.ready")).toHaveLength(
        2,
      );
    });

    async function twoRoomsHarness(warmPoolEnabled: boolean) {
      const clock = new FakeClock(1_000);
      const driver = new FakeDriver({
        availableOsVersions: ["26.5"],
        clock,
        latencyMs: { makeReady: 50 },
        platform: "ios",
      });
      const harness = await createHarness({
        driver,
        limits: {
          android: { maxDevices: 1, maxRunning: 1 },
          ios: { maxDevices: 3, maxRunning: 3 },
          maxRunning: 3,
        },
        warmPoolEnabled,
      });
      return { clock, driver, harness };
    }

    it("a request arriving while another request is creating its own device provisions its own device rather than waiting for that one", async () => {
      const { clock, driver, harness } = await twoRoomsHarness(true);

      const first = harness.engine.request(request, { ownerId: "a", requesterId: "a" });
      await vi.waitFor(() =>
        expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1),
      );
      const second = harness.engine.request(request, { ownerId: "b", requesterId: "b" });
      await flush();
      // why: Before either boot ends: the second request did not wait for the first one's device.
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
      clock.advance(50);
      await flush();
      clock.advance(50);
      const granted = await Promise.all([first, second]);

      expect(granted[0].device.id).not.toBe(granted[1].device.id);
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
    });

    it("a request arriving while another request is booting a shut-down device provisions its own device rather than waiting for that one", async () => {
      const { clock, driver, harness } = await twoRoomsHarness(false);
      // why: a released virtual device is destroyed, so the shut-down device is seeded.
      const seeding = seedReady(harness);
      await flush();
      clock.advance(50);
      const held = await seeding;
      await harness.registry.transitionDevice(
        held.id,
        "shutdown",
        businessEvent("device.shutdown", { deviceId: held.id, initiator: "lease-engine" }),
      );

      const booting = harness.engine.request(request, { ownerId: "b", requesterId: "b" });
      await vi.waitFor(() =>
        expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(2),
      );
      const other = harness.engine.request(request, { ownerId: "c", requesterId: "c" });
      await flush();
      // why: Before either boot ends: the other request did not wait for the one booting.
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
      clock.advance(50);
      await flush();
      clock.advance(50);
      const granted = await Promise.all([booting, other]);

      expect(granted[0].device.id).toBe(held.id);
      expect(granted[1].device.id).not.toBe(held.id);
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
    });

    it("under noWait a request arriving during a warm-pool boot provisions its own device", async () => {
      const { clock, driver, seeded, harness } = await shutdownDeviceBooting();

      const second = harness.engine.request(request, {
        noWait: true,
        ownerId: "b",
        requesterId: "b",
      });
      await flush();
      clock.advance(50);
      const granted = await second;

      expect(granted.device.id).not.toBe(seeded.id);
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
    });

    it("a request waiting on a warm-pool boot that fails re-plans on the kick and boots the device the failed boot left", async () => {
      const { clock, driver, seeded, harness } = await shutdownDeviceBooting(true);

      const second = harness.engine.request(request, { ownerId: "b", requesterId: "b" });
      await flush();
      clock.advance(50);
      await flush();
      // why: The kick from the failed boot woke the request: it has started booting the device itself.
      expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(3);
      clock.advance(50);
      const granted = await second;
      await harness.engine.settle();

      // why: The failed boot left the device `shutdown` and unclaimed, so the request boots it itself.
      expect(granted.device.id).toBe(seeded.id);
      expect(driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(3);
      expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(1);
    });
  });

  it("a release at the running cap with a class request waiting provisions a new device for it, the released one being destroyed", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      availableOsVersions: ["26.0"],
      clock,
      knownModels: ["iPhone 15", "iPhone 17"],
      modelClasses: { "iPhone 15": "phone", "iPhone 17": "phone" },
      platform: "ios",
    });
    const harness = await createHarness({
      driver,
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 2, maxRunning: 1 },
        maxRunning: 1,
      },
      modelPreferences: { ios: { phone: ["iPhone 17", "iPhone 15"] } },
    });
    const iphone15 = await seedReady(harness, {
      physical: false,
      model: "iPhone 15",
      osVersion: "26.0",
      platform: "ios",
    });
    const holder = await harness.engine.request(
      { model: "iPhone 15", osVersion: "26.0", platform: "ios" },
      { ownerId: "holder", requesterId: "holder" },
    );
    expect(holder.device.id).toBe(iphone15.id);
    const waiter = harness.engine.request(
      { class: "phone", platform: "ios" },
      { ownerId: "waiter", requesterId: "waiter" },
    );
    await flush();
    expect(harness.engine.queueDepth).toBe(1);

    await harness.engine.release(holder.lease.id, "explicit");
    const granted = await waiter;
    await harness.engine.settle();

    expect(granted.device.id).not.toBe(iphone15.id);
    expect(granted.device.spec.model).toBe("iPhone 17");
    expect(harness.registry.snapshot.devices.find((item) => item.id === iphone15.id)?.state).toBe(
      "deleted",
    );
    expect(driver.calls.filter((call) => call.operation === "provision")).toHaveLength(2);
  });

  it("destroys a released iOS device instead of booting it back when the running limit has room", async () => {
    const driver = new FakeDriver({
      knownModels: ["iPhone 16"],
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
    });
    const harness = await createHarness({ driver, startPool: true });
    const first = await harness.engine.request(request, { ownerId: "a", requesterId: "a" });

    await harness.engine.release(first.lease.id, "explicit");
    await harness.engine.settle();

    expect(
      harness.registry.snapshot.devices.find((item) => item.id === first.device.id)?.state,
    ).toBe("deleted");
    const releasedDriverId = harness.registry.snapshot.devices.find(
      (item) => item.id === first.device.id,
    )?.driverDeviceId;
    expect(
      driver.calls.filter(
        (call) =>
          call.operation === "makeReady" &&
          (call.arguments[0] as { readonly deviceId: string }).deviceId === releasedDriverId,
      ),
    ).toHaveLength(1);
  });

  it("with warmPool disabled a released fake iOS device and a released fake Android device are both deleted, with no reclaim", async () => {
    const clock = new FakeClock(1_000);
    const ios = new FakeDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" });
    const android = new FakeDriver({ availableOsVersions: ["36"], clock, platform: "android" });
    const harness = await createHarness({
      driver: ios,
      drivers: [ios, android],
      limits: {
        android: { maxDevices: 2, maxRunning: 2 },
        ios: { maxDevices: 2, maxRunning: 2 },
        maxRunning: 4,
      },
      warmPoolEnabled: false,
    });
    const iosLease = await harness.engine.request(request, { ownerId: "i", requesterId: "i" });
    const androidLease = await harness.engine.request(androidSpec, {
      ownerId: "a",
      requesterId: "a",
    });

    await harness.engine.release(iosLease.lease.id, "explicit");
    await harness.engine.release(androidLease.lease.id, "explicit");
    await harness.engine.settle();

    const state = (id: string) =>
      harness.registry.snapshot.devices.find((item) => item.id === id)?.state;
    expect(state(iosLease.device.id)).toBe("deleted");
    expect(state(androidLease.device.id)).toBe("deleted");
    const events = harness.bus.replay();
    expect(events.filter((event) => event.event === "device.reclaimed")).toEqual([]);
    expect(
      events.filter((event) => event.event === "device.deleted").map((event) => event.payload),
    ).toMatchObject([
      { deviceId: iosLease.device.id, initiator: "lease-end" },
      { deviceId: androidLease.device.id, initiator: "lease-end" },
    ]);
  });
});

describe("createLeasing warm pool on an Android driver of two backends", () => {
  const limits = {
    android: { maxDevices: 3, maxRunning: 3 },
    ios: { maxDevices: 1, maxRunning: 1 },
    maxRunning: 3,
  };
  const twoBackends = () =>
    new FakeDriver({
      availableOsVersions: ["36"],
      backends: [{ id: "redroid" }, { id: "avd" }],
      clock: new FakeClock(1_000),
      knownModels: [androidRequest.model],
      platform: "android",
    });

  it("learns a kind only from a grant on the platform's first running backend, and fills a target on that backend", async () => {
    const learnedBy = async (requires: readonly string[]) => {
      const harness = await createHarness({
        driver: twoBackends(),
        limits,
        startPool: true,
      });
      const granted = await harness.engine.request(androidRequest, {
        ownerId: "a",
        requesterId: "a",
        requires,
      });
      await harness.engine.release(granted.lease.id, "explicit");
      await flush();
      await harness.engine.core.passWarmPool();
      const backend = granted.device.spec.backend;
      const learned = harness.engine
        .figures()
        .targets.filter((target) => target.origin === "learned");
      harness.engine.dispose();
      return { backend, learned: learned.length };
    };

    expect(await learnedBy([]), "first backend").toEqual({ backend: "redroid", learned: 1 });
    expect(await learnedBy(["avd"]), "second backend").toEqual({ backend: "avd", learned: 0 });

    const driver = twoBackends();
    const harness = await createHarness({
      driver,
      limits,
      startPool: true,
      warmPool: {
        targets: [{ count: 1, model: androidRequest.model, osVersion: "36", platform: "android" }],
      },
    });
    await harness.engine.core.passWarmPool();
    await vi.waitFor(() =>
      expect(harness.registry.snapshot.virtualDevices.map((device) => device.spec.backend)).toEqual(
        ["redroid"],
      ),
    );
    harness.engine.dispose();
  });
});

describe("createLeasing at the default warm pool setting", () => {
  it("learns no kind from a lease granted and released with no warmPool config, and boots no device after it ends", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      knownModels: [request.model],
      platform: "ios",
    });
    const harness = await createHarness({
      driver,
      startPool: true,
      warmPoolEnabled: testConfig().warmPool.enabled,
    });
    const granted = await harness.engine.request(request, { ownerId: "a", requesterId: "a" });
    await harness.engine.release(granted.lease.id, "explicit");
    await flush();
    await harness.engine.core.passWarmPool();
    await harness.engine.settle();

    expect({
      learned: harness.engine.figures().targets,
      states: harness.registry.snapshot.devices.map((item) => item.state),
    }).toEqual({ learned: [], states: ["deleted"] });
  });
});

describe("createLeasing queued device cleanup", () => {
  it("keeps an old shut-down device ready across reaper passes while its requester waits behind the queue head", async () => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      knownModels: ["iPhone 16"],
      platform: "ios",
    });
    const android = new FakeDriver({
      availableOsVersions: ["35"],
      clock: new FakeClock(1_000),
      platform: "android",
    });
    const harness = await createHarness({
      driver,
      drivers: [driver, android],
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 3,
      },
    });
    const other = { model: "Pixel 9", osVersion: "35", platform: "android" } as const;
    await harness.engine.request(request, {
      ownerId: "holder",
      requesterId: "holder",
      ttlMs: 3_600_000,
    });
    // why: a released virtual device is destroyed, so the old shut-down device is seeded.
    const previous = await seedReady(harness, { ...other, physical: false }, "full", android);
    await harness.registry.transitionDevice(
      previous.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: previous.id, initiator: "lease-engine" }),
    );
    harness.clock.advance(10_001);
    await harness.engine.convergeRunningCapacity();
    const pending = ["head", "behind"].map((requesterId, index) =>
      harness.engine
        .request(index === 0 ? request : other, {
          ownerId: requesterId,
          requesterId,
        })
        .catch((error: unknown) => error),
    );
    await flush();
    await harness.engine.core.passWarmPool();
    await harness.engine.settle();
    const state = () =>
      harness.registry.snapshot.devices.find((device) => device.id === previous.id)?.state;
    expect(harness.engine.waitingRequests().map((entry) => entry.requesterId)).toEqual([
      "head",
      "behind",
    ]);
    expect(state()).toBe("ready");
    const reaper = new CleanupReaper({
      clock: harness.clock,
      config: { ...config(), diskPressure: { freeBytesThreshold: 10 * gibibyte } },
      eventBus: harness.bus,
      executor: harness.engine.cleanup,
      filesystem: new MemoryFilesystem(),
      registry: harness.registry,
      targetedDevices: () => harness.engine.core.targetedDevices(),
    });
    try {
      for (let pass = 0; pass < 2; pass += 1) {
        await reaper.run();
        await harness.engine.settle();
      }
      expect(
        harness.bus
          .replay()
          .filter(
            (event) =>
              event.event === "device.shutdown" &&
              event.payload.deviceId === previous.id &&
              event.payload.initiator === "cleanup-reaper",
          ),
        "a device booted for a queued requester must not be reaped",
      ).toEqual([]);
      expect(state()).toBe("ready");
      await harness.engine.cancelPending("behind");
      expect(
        [...(await harness.engine.core.targetedDevices())],
        "cancelling the waiter removes cleanup protection immediately",
      ).not.toContain(previous.id);
    } finally {
      reaper.dispose();
      await harness.engine.cancelPending("head");
      await harness.engine.cancelPending("behind");
      await Promise.all(pending);
      harness.engine.dispose();
    }
  });
});
