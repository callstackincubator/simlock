import { describe, expect, it, vi } from "vitest";
import { DriverCrashError } from "../driver-api/index.js";
import { type LeaseProgress } from "../core/domain/index.js";
import type { ExactDeviceRequest, VirtualSpec } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { IosDownloadFloorError, IosVersionOutOfRangeError } from "../drivers/ios/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import {
  request,
  createHarness,
  seedReady,
  flush,
  settledOrPending,
} from "./test-create-leasing.js";
import { businessEvent, eventPayload } from "../test-support/events.js";

describe("createLeasing warm targets", () => {
  const target = {
    count: 2,
    model: "iPhone 16",
    osVersion: "26.5",
    platform: "ios",
  } as const;
  const roomy = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 4, maxRunning: 4 },
    maxRunning: 4,
  };
  const eventsNamed = (harness: Awaited<ReturnType<typeof createHarness>>, name: string) =>
    harness.bus.replay().filter((event) => event.event === name);

  const evictionLimits = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 2, maxRunning: 1 },
    maxRunning: 1,
  };
  const stoppedCase = (
    named: {
      readonly name: string;
      readonly granted: boolean;
      readonly idle?: Omit<typeof request, "model"> & { readonly model: string };
      readonly stays?: readonly string[];
    } & Partial<{
      creations: number;
      latency: { provision: number };
      limits: typeof roomy;
      shutDown: boolean;
    }>,
  ) => ({ creations: 0, latency: {}, limits: roomy, shutDown: false, ...named });
  const stoppedCases = [
    stoppedCase({ name: "a ready device", granted: true, idle: request }),
    stoppedCase({ name: "a shut-down device", granted: true, idle: request, shutDown: true }),
    stoppedCase({
      name: "a creation under way",
      granted: true,
      creations: 1,
      latency: { provision: 50 },
    }),
    stoppedCase({ name: "a creation to start", granted: false }),
    stoppedCase({
      name: "an eviction of an idle device",
      granted: false,
      idle: { ...request, model: "iPhone SE" },
      limits: evictionLimits,
      stays: ["ready"],
    }),
    stoppedCase({
      name: "a deletion of an idle device at the device limit",
      granted: false,
      idle: { ...request, model: "iPhone SE" },
      limits: {
        android: evictionLimits.android,
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 1,
      },
      shutDown: true,
      stays: ["shutdown"],
    }),
  ];

  async function seedStoppedCase(
    harness: Awaited<ReturnType<typeof createHarness>>,
    stopped: (typeof stoppedCases)[number],
  ) {
    if (stopped.idle === undefined) return;
    const idle = await seedReady(harness, { ...stopped.idle, physical: false });
    if (!stopped.shutDown) return;
    await harness.registry.transitionDevice(
      idle.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: idle.id, initiator: "lease-engine" }),
    );
  }

  function expectStays(
    harness: Awaited<ReturnType<typeof createHarness>>,
    stopped: (typeof stoppedCases)[number],
  ) {
    if (stopped.stays === undefined) return;
    expect(
      harness.registry.snapshot.devices.map((device) => device.state),
      stopped.name,
    ).toEqual(stopped.stays);
    expect(
      harness.registry.snapshot.devices.filter((device) =>
        harness.engine.core.claims.isClaimed(device.id),
      ),
      `${stopped.name}: a device still claimed`,
    ).toEqual([]);
  }

  async function drain(
    harness: Awaited<ReturnType<typeof createHarness>>,
    driverClock?: FakeClock,
    stepMs = 50,
  ) {
    for (let round = 0; round < 40; round += 1) {
      await flush();
      harness.clock.advance(stepMs);
      driverClock?.advance(stepMs);
    }
    await flush();
    await harness.engine.settle();
  }

  it("after daemon.started with a target of two and no devices, creates two devices one after the other, the second only after the first is ready", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock,
      latencyMs: { makeReady: 50 },
      platform: "ios",
    });
    const harness = await createHarness({ driver, limits: roomy, warmPool: { targets: [target] } });
    await harness.engine.convergeRunningCapacity();

    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await flush();
    // why: The first is mid-boot: created, not yet ready, and no second one started.
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);
    expect(eventsNamed(harness, "device.ready")).toHaveLength(0);
    await drain(harness, clock);

    const order = harness.bus
      .replay()
      .map((event) => event.event)
      .filter((name) => name === "device.provisioned" || name === "device.ready");
    expect(order).toEqual([
      "device.provisioned",
      "device.ready",
      "device.provisioned",
      "device.ready",
    ]);
    expect(harness.registry.snapshot.devices.map((device) => device.state)).toEqual([
      "ready",
      "ready",
    ]);
  });

  it("on a graceful drain finishes the creation in flight and creates no further device for the target", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock,
      latencyMs: { makeReady: 50 },
      platform: "ios",
    });
    const harness = await createHarness({ driver, limits: roomy, warmPool: { targets: [target] } });
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await flush();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);

    const draining = harness.engine.core.drain();
    await drain(harness, clock);
    await draining;

    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);
    expect(harness.registry.snapshot.devices.map((device) => device.state)).toEqual(["ready"]);
  });

  it("after stopCreations plans a request to a ready device, a boot and a creation under way as before, and starts no creation and no eviction", async () => {
    for (const stopped of stoppedCases) {
      const { granted, name } = stopped;
      const clock = new FakeClock(1_000);
      const driver = new FakeDriver({
        availableOsVersions: ["26.5"],
        clock,
        latencyMs: stopped.latency,
        platform: "ios",
      });
      const harness = await createHarness({
        driver,
        limits: stopped.limits,
        warmPoolEnabled: false,
      });
      await seedStoppedCase(harness, stopped);
      const provisionsBefore = driver.calls.filter((call) => call.operation === "provision").length;
      const asked = harness.engine.request(request, { ownerId: name, requesterId: name });
      if (stopped.creations > 0) await flush();
      harness.engine.leasing.stopCreations();

      clock.advance(100);
      harness.clock.advance(100);
      const outcome = await settledOrPending(asked);

      expect(outcome !== "still pending", name).toBe(granted);
      expect(
        driver.calls.filter((call) => call.operation === "provision").length - provisionsBefore,
        name,
      ).toBe(stopped.creations);
      expectStays(harness, stopped);
      expect(harness.engine.runningCapacity.global.reserved, name).toBe(0);
    }
  });

  it("on a graceful drain waits for a creation whose driver ignores the signal, and the device ends ready", async () => {
    // why: a driver that does not read `signal`, as iOS does, holds its creation until the test lets it end.
    class IgnoringDriver extends FakeDriver {
      finish: () => void = () => undefined;
      override async provision(
        spec: Parameters<FakeDriver["provision"]>[0],
      ): ReturnType<FakeDriver["provision"]> {
        await new Promise<void>((resolve) => {
          this.finish = resolve;
        });
        return super.provision(spec);
      }
    }
    const clock = new FakeClock(1_000);
    const driver = new IgnoringDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" });
    const harness = await createHarness({ driver, limits: roomy, warmPool: { targets: [target] } });
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await flush();

    let drained = false;
    const draining = harness.engine.core.drain().then(() => {
      drained = true;
    });
    await flush();
    expect(drained).toBe(false);
    driver.finish();
    await drain(harness, clock);
    await draining;

    expect(harness.registry.snapshot.devices.map((device) => device.state)).toEqual(["ready"]);
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);
  });

  it("creates no device for a target once the warm pool is closed for a stop", async () => {
    const harness = await createHarness({ limits: roomy, warmPool: { targets: [target] } });
    await harness.engine.convergeRunningCapacity();
    harness.engine.core.closeWarmPool();

    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);

    expect(eventsNamed(harness, "device.provisioned")).toEqual([]);
  });

  it("grants the first lease of the targeted kind from a ready device with no booting stage, then keeps the count by creating another", async () => {
    const harness = await createHarness({ limits: roomy, warmPool: { targets: [target] } });
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);
    const progress: LeaseProgress[] = [];

    const granted = await harness.engine.request(request, {
      onProgress: (update) => progress.push(update),
      ownerId: "agent",
      requesterId: "agent",
      ttlMs: 3_600_000,
    });
    await drain(harness);

    expect(progress.map((update) => update.stage)).not.toContain("booting");
    expect(progress.map((update) => update.stage)).not.toContain("provisioning");
    expect(eventsNamed(harness, "lease.granted")[0]).toMatchObject({ payload: { source: "warm" } });
    const states = harness.registry.snapshot.devices.map((device) => device.state).sort();
    expect(states).toEqual(["leased", "ready", "ready"]);
    expect(granted.device.spec).toMatchObject({ model: "iPhone 16", osVersion: "26.5" });
  });

  it("makes one creation attempt per allowed attempt when every boot fails, and recovers when one succeeds", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" });
    driver.failOn("makeReady", 1, new DriverCrashError("no boot"));
    driver.failOn("makeReady", 2, new DriverCrashError("no boot"));
    const harness = await createHarness({
      driver,
      limits: roomy,
      warmPool: { targets: [{ ...target, count: 1 }] },
    });
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await harness.engine.settle();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);

    harness.clock.advance(60_000 - 1);
    await harness.engine.settle();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(1);
    harness.clock.advance(1);
    await harness.engine.settle();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(2);

    harness.clock.advance(2 * 60_000 - 1);
    await harness.engine.settle();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(2);
    harness.clock.advance(1);
    await harness.engine.settle();
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(3);
    expect(
      harness.registry.snapshot.devices.filter((device) => device.state === "ready"),
    ).toHaveLength(1);
  });

  it("with a target naming an OS that is not installed, starts no install", async () => {
    const install = vi.fn(async () => ({ outcome: "installed" as const, version: "27.0" }));
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
    });
    const harness = await createHarness({
      components: { claimProvision: () => () => undefined, install },
      driver,
      limits: roomy,
      warmPool: { targets: [{ ...target, osVersion: "27.0" }] },
    });
    await harness.engine.convergeRunningCapacity();

    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);

    expect(install).not.toHaveBeenCalled();
    expect(eventsNamed(harness, "component.install-started")).toEqual([]);
    expect(driver.calls.filter((call) => call.operation === "installComponent")).toEqual([]);
    expect(harness.registry.snapshot.devices).toEqual([]);
  });

  it("doctor names a component install only for a warm target a download could meet, and gives the driver's refusal and no install for an iOS version outside its model's range or a model whose newest runtime is below iOS 16.0, and Xcode for a version below 16.0 the model does run", async () => {
    // why: the iOS driver's verdicts for two models of the recorded Xcode 27.2 catalog (`xcrun@27.2-27B52.json`): iPhone 8 pairs with iOS 11.0 to 16.9, iPhone 7 with iOS 15 at the newest.
    const iPhone8 = {
      identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-8",
      maxRuntimeVersion: 1_050_880,
      maxRuntimeVersionListed: true,
      minRuntimeVersion: 720_896,
      name: "iPhone 8",
      productFamily: "iPhone",
    };
    const refusals: Readonly<Record<string, () => Error>> = {
      "iPhone 7": () => new IosDownloadFloorError("15"),
      "iPhone 8": () => new IosVersionOutOfRangeError("iPhone 8", "17.0", iPhone8),
      "iPhone 13": () => new IosDownloadFloorError("15.5"),
    };
    class IosVerdicts extends FakeDriver {
      override async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
        const refusal = refusals[request.model];
        if (refusal !== undefined) throw refusal();
        return super.resolveSpec(request);
      }
    }
    const harness = await createHarness({
      driver: new IosVerdicts({
        availableOsVersions: ["26.5"],
        clock: new FakeClock(1_000),
        knownModels: ["iPhone 7", "iPhone 8", "iPhone 13", "iPhone 16"],
        platform: "ios",
      }),
      limits: roomy,
      startPool: true,
      warmPool: {
        targets: [
          { count: 1, model: "iPhone 8", osVersion: "17.0", platform: "ios" },
          { count: 1, model: "iPhone 7", platform: "ios" },
          { count: 1, model: "iPhone 16", osVersion: "27.0", platform: "ios" },
          { count: 1, model: "iPhone 13", osVersion: "15.5", platform: "ios" },
        ],
      },
    });
    await harness.engine.core.passWarmPool();
    await harness.engine.settle();

    const report = await harness.engine.core.doctor.reconcile();

    expect(
      report.findings.filter((finding) => finding.kind === "warm-pool-target-unreachable"),
    ).toEqual([
      {
        kind: "warm-pool-target-unreachable",
        message: "iPhone 8 supports iOS 11.0-16.9; iOS 17.0 is out of range",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "change or remove the target in warmPool.targets",
        target: "iPhone 8 / 17.0 / full",
      },
      {
        kind: "warm-pool-target-unreachable",
        message:
          "iOS 15 predates Xcode's automatic download support (introduced for iOS 16.0 and newer); install it manually via Xcode",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "change or remove the target in warmPool.targets",
        target: "iPhone 7 / full",
      },
      {
        kind: "warm-pool-target-unreachable",
        message: "iOS 27.0 is not installed",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "run simlock component install ios 27.0",
        target: "iPhone 16 / 27.0 / full",
      },
      {
        kind: "warm-pool-target-unreachable",
        message:
          "iOS 15.5 is not installed, and iOS 16.0 is the oldest runtime Simlock can install",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "install iOS 15.5 from Xcode, or remove the target from warmPool.targets",
        target: "iPhone 13 / 15.5 / full",
      },
    ]);
  });

  it("under fresh identity, creates a device before any lease, and after that lease ends and the spent device is deleted, creates the next", async () => {
    const harness = await createHarness({
      identity: { android: "reusable", ios: "fresh" },
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 2,
      },
      warmPool: { targets: [{ ...target, count: 1 }] },
    });
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);
    const [first] = harness.registry.snapshot.devices;
    expect(harness.registry.snapshot.devices).toHaveLength(1);
    expect(first).toMatchObject({ leaseIdentity: "fresh", state: "ready" });

    const granted = await harness.engine.request(request, {
      ownerId: "a",
      requesterId: "a",
      ttlMs: 3_600_000,
    });
    expect(granted.device.id).toBe(first?.id);
    await harness.engine.release(granted.lease.id, "explicit");
    await drain(harness);

    const devices = harness.registry.snapshot.devices.filter(
      (device) => device.state !== "deleted",
    );
    expect(
      harness.registry.snapshot.devices.find((device) => device.id === first?.id),
    ).toMatchObject({ state: "deleted" });
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ leaseIdentity: "fresh", state: "ready" });
    expect(devices[0]?.id).not.toBe(first?.id);
    expect(eventsNamed(harness, "device.provisioned")).toHaveLength(2);
  });

  it("shuts a never-leased ready device no target counts down with initiator warm-pool once it has been idle past idle.shutdownAfterMs", async () => {
    const harness = await createHarness({ limits: roomy });
    const device = await seedReady(harness);
    await harness.engine.convergeRunningCapacity();

    // why: a pass runs on a trigger, and the periodic tick is 30 s away: a daemon.started fact is one
    // at the threshold and one millisecond past it.
    harness.clock.advance(10_000);
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);
    expect(harness.registry.snapshot.devices.find((item) => item.id === device.id)?.state).toBe(
      "ready",
    );
    expect(eventsNamed(harness, "device.shutdown")).toEqual([]);

    harness.clock.advance(1);
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);

    expect(harness.registry.snapshot.devices.find((item) => item.id === device.id)?.state).toBe(
      "shutdown",
    );
    expect(eventsNamed(harness, "device.shutdown")).toMatchObject([
      { payload: { deviceId: device.id, initiator: "warm-pool" } },
    ]);
  });

  it("keeps a never-leased ready device a target counts past idle.shutdownAfterMs", async () => {
    const harness = await createHarness({
      limits: roomy,
      warmPool: { targets: [{ ...target, count: 1 }] },
    });
    const device = await seedReady(harness);
    await harness.engine.convergeRunningCapacity();
    harness.bus.emit(
      "daemon.started",
      eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
      "test",
    );
    await drain(harness);

    harness.clock.advance(5 * 60_000);
    await harness.engine.settle();

    expect(harness.registry.snapshot.devices.find((item) => item.id === device.id)?.state).toBe(
      "ready",
    );
    expect(eventsNamed(harness, "device.shutdown")).toEqual([]);
  });
});

describe("createLeasing's port for the warm pool", () => {
  it("answers each platform's configured default mode, and full where none is configured", async () => {
    const { engine } = await createHarness({ defaultModes: { ios: "slim" } });

    const { defaultMode } = engine.leasing.corePorts.warmPoolDemand;

    expect([defaultMode("ios"), defaultMode("android")]).toEqual(["slim", "full"]);
  });

  it("resolves a configured target with no tag to the spec a tagless lease would get", async () => {
    const tag = "google_apis_playstore";
    const driver = () =>
      new FakeDriver({
        availableOsVersions: ["36", "37"],
        clock: new FakeClock(1_000),
        images: [
          { abi: "arm64-v8a", runtime: "36", tag },
          { abi: "arm64-v8a", runtime: "37", tag: "google_apis" },
        ],
        platform: "android",
        taggedRefusals: ["Pixel 6"],
      });
    const resolveTarget = async (model: string, defaultImageTags: { android?: string }) => {
      const { engine } = await createHarness({ defaultImageTags, driver: driver() });
      return engine.leasing.corePorts.warmPoolDemand.resolve({
        model,
        physical: false,
        platform: "android",
      });
    };
    const spec = (model: string, osVersion: string, imageTag?: string) => ({
      spec: {
        model,
        osVersion,
        physical: false,
        platform: "android",
        ...(imageTag === undefined ? {} : { imageTag }),
      },
    });

    expect(await resolveTarget("Pixel 9", { android: tag })).toEqual(spec("Pixel 9", "36", tag));
    expect(await resolveTarget("Pixel 6", { android: tag })).toEqual(spec("Pixel 6", "37"));
    expect(await resolveTarget("Pixel 9", {})).toEqual(spec("Pixel 9", "37"));
  });
});
