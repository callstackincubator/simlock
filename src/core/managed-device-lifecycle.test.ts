import { describe, expect, it, vi } from "vitest";

import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { DeviceOperationClaims } from "./device-operation-claims.js";
import { assertVirtual } from "./domain/index.js";
import {
  type DeviceState,
  type DeviceTransitionUpdate,
  DriverCrashError,
  type PhysicalDevice,
  type VirtualDevice,
} from "../driver-api/index.js";
import { DriverCatalog } from "./driver-catalog.js";
import { FakeDriver } from "../driver-api/testing.js";
import { ManagedDeviceLifecycle } from "./managed-device-lifecycle.js";
import type { Registry } from "./registry.js";
import { loadTestRegistry, openTestState } from "./testing.js";
import { SerializedDecision } from "./domain/index.js";
import { businessEvent } from "../test-support/events.js";

/** The registry's transition, narrowed to the virtual device every test here acts on. */
async function transitionVirtual(
  registry: Registry,
  deviceId: string,
  to: DeviceState,
  event?: Parameters<Registry["transitionDevice"]>[2],
  update?: DeviceTransitionUpdate,
): Promise<VirtualDevice> {
  return assertVirtual(await registry.transitionDevice(deviceId, to, event, update));
}

async function createHarness(
  makeDriver: (clock: FakeClock) => FakeDriver = (clock) =>
    new FakeDriver({ clock, platform: "ios" }),
) {
  const clock = new FakeClock(1_000);
  const eventBus = new EventBus(clock);
  const driver = makeDriver(clock);
  let nextId = 0;
  const registry = await loadTestRegistry({
    clock,
    eventBus,
    idGenerator: { generate: () => `${nextId++}` },
  });
  const claims = new DeviceOperationClaims();
  const lifecycle = new ManagedDeviceLifecycle(
    new DriverCatalog([driver]),
    registry,
    new SerializedDecision(),
    claims,
    clock,
  );
  const driverDevice = await driver.provision({
    physical: false,
    model: "iPhone 16",
    osVersion: "26.5",
    platform: "ios",
  });
  const device = await registry.registerDevice({
    driverData: driverDevice.driverData,
    driverDeviceId: driverDevice.deviceId,
    provisionDuration: 0,
    spec: { physical: false, model: "iPhone 16", osVersion: "26.5", platform: "ios" },
  });
  return { claims, clock, device, driver, eventBus, lifecycle, registry };
}

async function readyDevice(harness: Awaited<ReturnType<typeof createHarness>>) {
  const booted = await harness.driver.makeReady(
    {
      address: harness.device.address ?? "",
      deviceId: harness.device.driverDeviceId,
      driverData: harness.device.driverData,
    },
    { mode: "full", purpose: "prepare" },
  );
  return transitionVirtual(
    harness.registry,
    harness.device.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: harness.device.id }),
    { address: booted.address },
  );
}

async function shutdownDevice(
  harness: Awaited<ReturnType<typeof createHarness>>,
  ready: Awaited<ReturnType<typeof readyDevice>>,
) {
  await harness.driver.shutdown({
    address: ready.address ?? "",
    deviceId: ready.driverDeviceId,
    driverData: ready.driverData,
  });
  return transitionVirtual(
    harness.registry,
    ready.id,
    "shutdown",
    businessEvent("device.shutdown", { deviceId: ready.id, initiator: "lease-engine" }),
  );
}

describe("ManagedDeviceLifecycle", () => {
  it("replaces the stored address with the one makeReady re-read when booting a device for a lease", async () => {
    // The address a device is reachable at is a property of its current boot, not of the device:
    // an Android console port is assigned per boot, so a serial captured at provision goes stale
    // exactly in the warm-pool path (shutdown -> boot -> lease) that matters most. FakeDriver
    // returns a fresh address per boot for this reason; the registry must follow it. Driven
    // through `bootForLease`, the boot every lease grant of a shut-down device takes.
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const firstAddress = ready.address;
    const shutdown = await shutdownDevice(harness, ready);
    const claim = harness.claims.tryClaim(shutdown.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");

    const handoff = await harness.lifecycle.bootForLease(shutdown, claim);
    handoff?.claim.release();

    expect(firstAddress).toBeDefined();
    expect(handoff?.device.address).toBeDefined();
    expect(handoff?.device.address).not.toBe(firstAddress);
    expect(harness.registry.snapshot.virtualDevices[0]?.address).toBe(handoff?.device.address);
    // The ownership identity is not a per-boot fact and must not drift with the address.
    expect(handoff?.device.driverDeviceId).toBe(ready.driverDeviceId);
  });

  it("hands the driver a device marked virtual for makeReady, shutdown and destroy", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const shutdown = await shutdownDevice(harness, ready);
    const claim = harness.claims.tryClaim(shutdown.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");
    const booted = await harness.lifecycle.bootForLease(shutdown, claim);
    booted?.claim.release();
    const stopped = await harness.lifecycle.shutdown(
      booted?.device ?? shutdown,
      "lease-engine",
      "cleanup",
    );
    await harness.lifecycle.destroy(stopped ?? shutdown, "lease-engine", "cleanup");

    const handed = (operation: string) =>
      harness.driver.calls
        .filter((call) => call.operation === operation)
        .map((call) => call.arguments[0]);
    expect(handed("makeReady").at(-1)).toMatchObject({ physical: false });
    expect(handed("shutdown").at(-1)).toMatchObject({ physical: false });
    expect(handed("destroy")).toEqual([expect.objectContaining({ physical: false })]);
  });

  it("bootWarm makes a shut-down device ready and ends the boot claim, where bootForLease keeps it", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const shutdown = await shutdownDevice(harness, ready);
    const leaseClaim = harness.claims.tryClaim(shutdown.id, "boot");
    if (leaseClaim === undefined) throw new Error("expected boot claim");

    const handoff = await harness.lifecycle.bootForLease(shutdown, leaseClaim);

    expect(handoff?.device.state).toBe("ready");
    expect(harness.claims.isClaimed(shutdown.id)).toBe(true);
    handoff?.claim.release();
    const again = await shutdownDevice(harness, handoff?.device ?? ready);
    const warmClaim = harness.claims.tryClaim(again.id, "boot");
    if (warmClaim === undefined) throw new Error("expected boot claim");

    const booted = await harness.lifecycle.bootWarm(again, warmClaim);

    expect(booted).toMatchObject({ id: shutdown.id, state: "ready" });
    expect(harness.registry.snapshot.virtualDevices[0]?.state).toBe("ready");
    expect(harness.claims.isClaimed(shutdown.id)).toBe(false);
  });

  it("stamps readyAt with the moment a device becomes ready, on a boot for a lease and on a warm boot", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const shutdown = await shutdownDevice(harness, ready);
    harness.clock.advance(5_000);
    const leaseClaim = harness.claims.tryClaim(shutdown.id, "boot");
    if (leaseClaim === undefined) throw new Error("expected boot claim");

    const handoff = await harness.lifecycle.bootForLease(shutdown, leaseClaim);
    handoff?.claim.release();

    expect(handoff?.device.readyAt).toBe(6_000);
    expect(harness.registry.snapshot.virtualDevices[0]?.readyAt).toBe(6_000);

    const again = await shutdownDevice(harness, handoff?.device ?? ready);
    harness.clock.advance(7_000);
    const warmClaim = harness.claims.tryClaim(again.id, "boot");
    if (warmClaim === undefined) throw new Error("expected boot claim");

    await harness.lifecycle.bootWarm(again, warmClaim);

    expect(harness.registry.snapshot.virtualDevices[0]?.readyAt).toBe(13_000);
  });

  it("bootWarm ends the boot claim and leaves the device shut down when the boot fails", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const shutdown = await shutdownDevice(harness, ready);
    const claim = harness.claims.tryClaim(shutdown.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");
    harness.driver.failOn("makeReady", 2, new DriverCrashError("emulator would not start"));

    await expect(harness.lifecycle.bootWarm(shutdown, claim)).rejects.toThrow(
      "emulator would not start",
    );

    expect(harness.registry.snapshot.virtualDevices[0]?.state).toBe("shutdown");
    expect(harness.claims.isClaimed(shutdown.id)).toBe(false);
  });

  it("bootWarm does nothing for a device that is no longer shut down", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    const claim = harness.claims.tryClaim(ready.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");
    const makeReadyCalls = harness.driver.calls.filter((call) => call.operation === "makeReady");

    await expect(harness.lifecycle.bootWarm(ready, claim)).resolves.toBeUndefined();

    expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toEqual(
      makeReadyCalls,
    );
  });

  it("shuts down and destroys only registry-owned, unleased devices in expected states", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);

    expect(
      await harness.lifecycle.shutdown(
        { ...ready, driverDeviceId: "not-owned" },
        "lease-engine",
        "cleanup",
      ),
    ).toBeUndefined();
    expect(harness.driver.calls.filter((call) => call.operation === "shutdown")).toHaveLength(0);

    const shutdown = await harness.lifecycle.shutdown(ready, "lease-engine", "cleanup");
    expect(shutdown).toMatchObject({ state: "shutdown" });
    const deleted = await harness.lifecycle.destroy(shutdown!, "lease-engine", "cleanup");
    expect(deleted).toMatchObject({ state: "deleted" });
    expect(harness.eventBus.replay().map((event) => event.event)).toContain("device.deleted");
  });

  it("does not touch leased devices and releases claims after driver failures", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    await harness.registry.createLease({
      deviceId: ready.id,
      requesterId: "agent",
      ownerId: "agent",
      ttlMs: 60_000,
      ttlDeadline: 2_000,
    });
    expect(await harness.lifecycle.shutdown(ready, "lease-engine", "cleanup")).toBeUndefined();
    expect(harness.driver.calls.filter((call) => call.operation === "shutdown")).toHaveLength(0);

    const failureHarness = await createHarness();
    const failureReady = await readyDevice(failureHarness);
    failureHarness.driver.failOn("shutdown", 1, new DriverCrashError("failed to stop"));
    await expect(
      failureHarness.lifecycle.shutdown(failureReady, "lease-engine", "cleanup"),
    ).rejects.toThrow("failed to stop");
    expect(
      await failureHarness.lifecycle.shutdown(failureReady, "lease-engine", "cleanup"),
    ).toMatchObject({
      state: "shutdown",
    });
  });

  it("holds an exclusive claim while readying a provisioned device for a lease is in flight", async () => {
    // `readyProvisionedForLease` takes its own claim (no caller hands it one): a second readying of
    // the same device, or any other operation on it, must find the device claimed until the first
    // has committed `ready`.
    const harness = await createHarness();
    harness.driver.hangMakeReady();

    const readying = harness.lifecycle.readyProvisionedForLease(harness.device);
    const readyingState = promiseState(readying);
    await vi.waitFor(() =>
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1),
    );
    expect(harness.claims.isClaimed(harness.device.id)).toBe(true);
    await expect(
      harness.lifecycle.readyProvisionedForLease(harness.device),
    ).resolves.toBeUndefined();
    // Both checks above ran with the driver call still in flight, not after it had returned.
    expect(readyingState.state).toBe("pending");

    harness.driver.releaseMakeReady();
    await expect(readying).resolves.toMatchObject({ device: { state: "ready" } });
    expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1);
  });

  it("retains a boot claim after readiness for the immediate lease handoff", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    await harness.driver.shutdown({
      address: ready.address ?? "",
      deviceId: ready.driverDeviceId,
      driverData: ready.driverData,
    });
    const shutdown = await transitionVirtual(
      harness.registry,
      ready.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: ready.id, initiator: "lease-engine" }),
    );
    const claim = harness.claims.tryClaim(shutdown.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");

    const handoff = await harness.lifecycle.bootForLease(shutdown, claim);
    expect(handoff).toMatchObject({ device: { state: "ready" } });
    await expect(
      harness.lifecycle.shutdown(handoff!.device, "lease-engine", "cleanup"),
    ).resolves.toBeUndefined();

    handoff!.claim.release();
    await expect(
      harness.lifecycle.shutdown(handoff!.device, "lease-engine", "cleanup"),
    ).resolves.toMatchObject({ state: "shutdown" });
  });

  it("nameForLease calls the driver's method on the driver, and reports a rename that throws as a failure", async () => {
    // why: a real driver keeps `this` state: a detached call would throw on every labelled warm lease.
    class MethodDriver extends FakeDriver {
      readonly renamed: { receiver: unknown; label: string }[] = [];
      constructor(clock: FakeClock, failure?: Error) {
        super({ clock, platform: "ios" });
        Object.defineProperty(this, "nameForLease", {
          value: function (this: MethodDriver, _device: unknown, label: string): Promise<void> {
            this.renamed.push({ receiver: this, label });
            return failure === undefined ? Promise.resolve() : Promise.reject(failure);
          },
        });
      }
    }
    const rename = new Error("rename wedged");
    const cases = [
      { failure: undefined, expected: { handoff: { device: { state: "ready" } } } },
      { failure: rename, expected: { failure: rename } },
    ];
    for (const c of cases) {
      const harness = await createHarness((clock) => new MethodDriver(clock, c.failure));
      const ready = await readyDevice(harness);
      const claim = harness.claims.tryClaim(ready.id, "boot");
      if (claim === undefined) throw new Error("expected boot claim");

      const named = await harness.lifecycle.nameForLease(ready, claim, "feature-x");
      named?.handoff.claim.release();

      expect(named).toMatchObject(c.expected);
      expect((harness.driver as MethodDriver).renamed).toEqual([
        { receiver: harness.driver, label: "feature-x" },
      ]);
    }
  });

  it("rebootForLease ends its boot claim when recording the rebooted device throws", async () => {
    const harness = await createHarness();
    const ready = await readyDevice(harness);
    vi.spyOn(harness.registry, "recordRebootedDevice").mockRejectedValueOnce(
      new Error("state.db is read-only"),
    );

    const claim = harness.claims.tryClaim(ready.id, "boot");
    if (claim === undefined) throw new Error("the device was already claimed");

    await expect(harness.lifecycle.rebootForLease(ready, claim, ["store"])).rejects.toThrow(
      "state.db is read-only",
    );

    expect(harness.claims.isClaimed(ready.id)).toBe(false);
  });

  describe("recoverLeased", () => {
    it("reboots a leased device under its own lease id without a registry transition", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });
      await harness.driver.shutdown({
        address: ready.address ?? "",
        deviceId: ready.driverDeviceId,
        driverData: ready.driverData,
      });

      const recovered = await harness.lifecycle.recoverLeased(ready, lease.id);

      expect(recovered).toMatchObject({ id: ready.id, state: "leased" });
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(2);
      expect(harness.registry.snapshot.leases).toContainEqual(lease);
      expect(harness.claims.isClaimed(ready.id)).toBe(false);
    });

    it("never touches a device leased under a different lease id", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });
      const makeReadyCallsBefore = harness.driver.calls.filter(
        (call) => call.operation === "makeReady",
      ).length;

      const recovered = await harness.lifecycle.recoverLeased(ready, "lse_someone-else");

      expect(recovered).toBeUndefined();
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(
        makeReadyCallsBefore,
      );
      expect(harness.claims.isClaimed(ready.id)).toBe(false);
    });

    it("returns undefined for a device that is not leased at all", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);

      expect(await harness.lifecycle.recoverLeased(ready, "lse_anything")).toBeUndefined();
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1);

      await harness.driver.shutdown({
        address: ready.address ?? "",
        deviceId: ready.driverDeviceId,
        driverData: ready.driverData,
      });
      const shutdown = await transitionVirtual(
        harness.registry,
        ready.id,
        "shutdown",
        businessEvent("device.shutdown", { deviceId: ready.id, initiator: "lease-engine" }),
      );
      expect(await harness.lifecycle.recoverLeased(shutdown, "lse_anything")).toBeUndefined();
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(1);
    });

    it("returns undefined and releases the claim when the lease ends mid-boot", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });
      harness.driver.hangMakeReady();

      const recovering = harness.lifecycle.recoverLeased(ready, lease.id);
      await vi.waitFor(() =>
        expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(
          2,
        ),
      );
      await harness.registry.beginRelease(lease.id);
      harness.driver.releaseMakeReady();

      expect(await recovering).toBeUndefined();
      expect(harness.claims.isClaimed(ready.id)).toBe(false);
    });

    it("does not act on a device already claimed for another operation", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });
      const claim = harness.claims.tryClaim(ready.id, "cleanup");
      if (claim === undefined) throw new Error("expected cleanup claim");
      const makeReadyCallsBefore = harness.driver.calls.filter(
        (call) => call.operation === "makeReady",
      ).length;

      const recovered = await harness.lifecycle.recoverLeased(ready, lease.id);

      expect(recovered).toBeUndefined();
      expect(harness.driver.calls.filter((call) => call.operation === "makeReady")).toHaveLength(
        makeReadyCallsBefore,
      );
      expect(harness.claims.operationFor(ready.id)).toBe("cleanup");
      claim.release();
    });

    it("propagates a driver failure and releases the claim so recovery can be retried", async () => {
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });
      harness.driver.failOn("makeReady", 2, new DriverCrashError("boot failed"));

      await expect(harness.lifecycle.recoverLeased(ready, lease.id)).rejects.toThrow("boot failed");
      expect(harness.claims.isClaimed(ready.id)).toBe(false);

      const retried = await harness.lifecycle.recoverLeased(ready, lease.id);
      expect(retried).toMatchObject({ id: ready.id, state: "leased" });
    });

    it("requests makeReady with purpose 'recover', never the default (finding #1, issue #87 review)", async () => {
      // why: Safety rule 2's crash-recovery exception may only reboot an already-provisioned,
      // still-leased device -- never apply any configuration change a normal "prepare" boot
      // might (the iOS driver's slim pass). `recoverLeased` must always ask for that narrower
      // contract explicitly; see `SimctlBackend.makeReady`'s dedicated coverage for what a
      // real driver does with it.
      const harness = await createHarness();
      const ready = await readyDevice(harness);
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        requesterId: "agent",
        ownerId: "agent",
        ttlMs: 60_000,
        ttlDeadline: 10_000,
      });

      await harness.lifecycle.recoverLeased(ready, lease.id);

      const recoveryCall = harness.driver.calls.filter((call) => call.operation === "makeReady")[
        harness.driver.calls.filter((call) => call.operation === "makeReady").length - 1
      ];
      expect(recoveryCall?.arguments[1]).toEqual({ mode: "full", purpose: "recover" });
    });
  });

  it("persists a driver's reported mode via the readyProvisionedForLease handoff path (#makeReadyForLease)", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const driver = new FakeDriver({ clock, mode: "slim", platform: "ios" });
    let nextId = 0;
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: { generate: () => `${nextId++}` },
    });
    const claims = new DeviceOperationClaims();
    const lifecycle = new ManagedDeviceLifecycle(
      new DriverCatalog([driver]),
      registry,
      new SerializedDecision(),
      claims,
      clock,
    );
    const driverDevice = await driver.provision({
      physical: false,
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    });
    const device = await registry.registerDevice({
      driverData: driverDevice.driverData,
      driverDeviceId: driverDevice.deviceId,
      provisionDuration: 0,
      spec: { physical: false, model: "iPhone 16", osVersion: "26.5", platform: "ios" },
    });

    const handoff = await lifecycle.readyProvisionedForLease(device);

    expect(handoff?.device).toMatchObject({ mode: "slim" });
  });

  it("bootForLease stores full, replacing a stored slim, when the driver reports no mode (#makeReadyForLease, shutdown path)", async () => {
    // A driver that reports no mode must not leave a previously stored "slim" on the record,
    // or a device that is no longer slim keeps reporting `mode: "slim"`.
    const harness = await createHarness();
    const ready = await transitionVirtual(
      harness.registry,
      harness.device.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: harness.device.id }),
      {
        address: harness.device.driverDeviceId,
        driverData: harness.device.driverData,
        mode: "slim",
      },
    );
    await harness.driver.shutdown({
      address: ready.address ?? "",
      deviceId: ready.driverDeviceId,
      driverData: ready.driverData,
    });
    const shutdown = await transitionVirtual(
      harness.registry,
      ready.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: ready.id, initiator: "lease-engine" }),
    );
    expect(shutdown.mode).toBe("slim");
    const claim = harness.claims.tryClaim(shutdown.id, "boot");
    if (claim === undefined) throw new Error("expected boot claim");

    // `harness.driver` (a plain `FakeDriver` with no `mode` option) reports no mode on this
    // boot -- the driver-side equivalent of a boot that did not slim.
    const handoff = await harness.lifecycle.bootForLease(shutdown, claim);

    expect(handoff?.device.mode).toBe("full");
  });

  it("readyProvisionedForLease stores full, replacing a stored slim, when the driver reports no mode (#makeReadyForLease, provisioning path)", async () => {
    // why: a device can't naturally re-enter "provisioning" once it leaves, so the persisted state is
    // seeded directly in the database (as a restarted daemon would load it) to exercise the same
    // provisioning-branch code path the "shutdown" test above covers for the other branch.
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const driver = new FakeDriver({ clock, platform: "ios" });
    const driverDevice = await driver.provision({
      physical: false,
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    });
    const state = await openTestState();
    const seeding = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: { generate: () => "stale_2" },
      state,
    });
    await seeding.registerDevice({
      driverData: driverDevice.driverData,
      driverDeviceId: driverDevice.deviceId,
      provisionDuration: 0,
      spec: { physical: false, model: "iPhone 16", osVersion: "26.5", platform: "ios" },
    });
    state.database.prepare("UPDATE devices SET mode = 'slim'").run();
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: { generate: () => "unused" },
      state,
    });
    const lifecycle = new ManagedDeviceLifecycle(
      new DriverCatalog([driver]),
      registry,
      new SerializedDecision(),
      new DeviceOperationClaims(),
      clock,
    );
    const device = registry.snapshot.virtualDevices[0];
    if (device === undefined) throw new Error("expected seeded device");
    expect(device.mode).toBe("slim");

    const handoff = await lifecycle.readyProvisionedForLease(device);

    expect(handoff?.device.mode).toBe("full");
  });

  describe("device mode on makeReady", () => {
    const slimSpec = {
      physical: false,
      mode: "slim",
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    } as const;

    async function slimHarness() {
      const clock = new FakeClock(1_000);
      const eventBus = new EventBus(clock);
      const driver = new FakeDriver({ clock, platform: "ios", slimmableOsVersions: ["26.5"] });
      let nextId = 0;
      const registry = await loadTestRegistry({
        clock,
        eventBus,
        idGenerator: { generate: () => `${nextId++}` },
      });
      const claims = new DeviceOperationClaims();
      const lifecycle = new ManagedDeviceLifecycle(
        new DriverCatalog([driver]),
        registry,
        new SerializedDecision(),
        claims,
        clock,
      );
      const driverDevice = await driver.provision(slimSpec);
      const device = await registry.registerDevice({
        driverData: driverDevice.driverData,
        driverDeviceId: driverDevice.deviceId,
        provisionDuration: 0,
        spec: slimSpec,
      });
      return { claims, device, driver, lifecycle, registry };
    }

    function makeReadyOptions(driver: FakeDriver): readonly unknown[] {
      return driver.calls
        .filter((call) => call.operation === "makeReady")
        .map((call) => call.arguments[1]);
    }

    it("passes a slim spec's mode to makeReady on a prepare boot, from provisioning and from shutdown", async () => {
      const harness = await slimHarness();

      const provisioned = await harness.lifecycle.readyProvisionedForLease(harness.device);
      if (provisioned === undefined) throw new Error("expected a ready device");
      provisioned.claim.release();
      const ready = provisioned.device;
      await harness.lifecycle.shutdown(ready, "lease-engine", "cleanup");
      const shutdown = harness.registry.snapshot.virtualDevices[0];
      if (shutdown === undefined) throw new Error("expected the device");
      const claim = harness.claims.tryClaim(shutdown.id, "boot");
      if (claim === undefined) throw new Error("expected boot claim");
      const handoff = await harness.lifecycle.bootForLease(shutdown, claim);

      expect(makeReadyOptions(harness.driver)).toEqual([
        { mode: "slim", purpose: "prepare" },
        { mode: "slim", purpose: "prepare" },
      ]);
      expect(ready.mode).toBe("slim");
      expect(handoff?.device.mode).toBe("slim");
    });

    it("passes a slim spec's mode on a recovery boot too, under purpose recover", async () => {
      const harness = await slimHarness();
      const provisioned = await harness.lifecycle.readyProvisionedForLease(harness.device);
      if (provisioned === undefined) throw new Error("expected a ready device");
      provisioned.claim.release();
      const ready = provisioned.device;
      const lease = await harness.registry.createLease({
        deviceId: ready.id,
        ownerId: "agent",
        requesterId: "agent",
        ttlDeadline: 10_000,
        ttlMs: 60_000,
      });

      await harness.lifecycle.recoverLeased(ready, lease.id);

      expect(makeReadyOptions(harness.driver).at(-1)).toEqual({ mode: "slim", purpose: "recover" });
    });
  });
});

declare const lifecycle: ManagedDeviceLifecycle;
declare const physicalDevice: PhysicalDevice;
declare const virtualDevice: VirtualDevice;

describe("the virtual-only lifecycle calls (ADR 0022 §4, §5)", () => {
  /** why: never run: every line must fail to compile, or its `@ts-expect-error` is itself an error. */
  function physicalCallsDoNotCompile(): void {
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.bootForLease(physicalDevice, undefined as never);
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.bootWarm(physicalDevice, undefined as never);
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.readyProvisionedForLease(physicalDevice);
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.shutdown(physicalDevice, "test", "cleanup");
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.destroy(physicalDevice, "test", "cleanup");
    // @ts-expect-error a physical record is not a VirtualDevice
    void lifecycle.recoverLeased(physicalDevice, "lse_1");
  }

  /** why: never run: the same calls with the virtual types are the ones that compile. */
  function virtualCallsCompile(): void {
    void lifecycle.bootForLease(virtualDevice, undefined as never);
    void lifecycle.bootWarm(virtualDevice, undefined as never);
    void lifecycle.readyProvisionedForLease(virtualDevice);
    void lifecycle.shutdown(virtualDevice, "lease-engine", "cleanup");
    void lifecycle.destroy(virtualDevice, "lease-engine", "cleanup");
    void lifecycle.recoverLeased(virtualDevice, "lse_1");
  }

  it("take a VirtualDevice and refuse a PhysicalDevice at compile time", () => {
    expect(physicalCallsDoNotCompile).toBeTypeOf("function");
    expect(virtualCallsCompile).toBeTypeOf("function");
  });
});
