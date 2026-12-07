import { describe, expect, it } from "vitest";
import { loadTestRegistry, testComponentWiring, testStateOf } from "./testing.js";

import { EventBus } from "../bus/index.js";
import { FakeClock, FakeSystemStats } from "../ports/index.js";
import { FakeDriver } from "./fake-driver.js";
import { Nuke } from "./nuke.js";
import { createTestEngine, type TestEngineConfig } from "../leasing/testing.js";

describe("Nuke", () => {
  it("destroys every registry device, never targets a foreign device, and reports the seeds it deleted", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: sequence(),
    });
    const driver = new FakeDriver({ clock, platform: "ios" });
    driver.setManagedReality({
      devices: [
        {
          address: "managed-address",
          deviceId: "managed",
          driverData: { fakeDeviceId: "managed" },
          runState: "running",
        },
        {
          address: "foreign-address",
          deviceId: "foreign",
          driverData: { fakeDeviceId: "foreign" },
          runState: "running",
        },
      ],
      processes: [],
    });
    const device = await registry.registerDevice({
      driverData: { fakeDeviceId: "managed" },
      driverDeviceId: "managed",
      provisionDuration: 0,
      spec: { physical: false, model: "Phone", osVersion: "1", platform: "ios" },
    });
    await registry.transitionDevice(device.id, "ready", {
      event: "device.ready",
      payload: { bootDuration: 0, deviceId: device.id },
    });
    const engine = createTestEngine({
      ...testComponentWiring({
        clock: clock,
        drivers: [driver],
        eventBus: eventBus,
        registry: registry,
      }),
      clock,
      config: config(),
      drivers: [driver],
      eventBus,
      idGenerator: sequence(),
      registry,
      state: testStateOf(registry),
      systemStats: new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 32 * 1024 ** 3,
      }),
    });

    driver.setSources([{ id: "seed-1", kind: "seed", model: "Phone", osVersion: "1" }]);

    const report = await new Nuke({ executor: engine, registry }).run({ deleteDevices: true });

    expect(report.deletedSeeds).toEqual(["seed-1"]);
    expect(registry.snapshot.devices[0]?.state).toBe("deleted");
    expect(driver.calls.filter((call) => call.operation === "destroy")).toEqual([
      expect.objectContaining({ arguments: [expect.objectContaining({ deviceId: "managed" })] }),
    ]);
    expect(driver.calls.flatMap((call) => call.arguments)).not.toContainEqual(
      expect.objectContaining({ deviceId: "foreign" }),
    );
  });

  it("with delete, deletes a device an earlier process left provisioning, reports it, and frees its slot for the next lease", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: sequence(),
    });
    const driver = new FakeDriver({ availableOsVersions: ["1"], clock, platform: "android" });
    driver.setManagedReality({
      devices: [
        {
          address: "stalled-address",
          deviceId: "stalled",
          driverData: { fakeDeviceId: "stalled" },
          runState: "stopped",
        },
      ],
      processes: [],
    });
    const stalled = await registry.registerDevice({
      driverData: { fakeDeviceId: "stalled" },
      driverDeviceId: "stalled",
      provisionDuration: 0,
      spec: { physical: false, model: "Phone", osVersion: "1", platform: "android" },
    });
    expect(registry.snapshot.devices).toMatchObject([{ id: stalled.id, state: "provisioning" }]);
    const engine = createTestEngine({
      ...testComponentWiring({
        clock: clock,
        drivers: [driver],
        eventBus: eventBus,
        registry: registry,
      }),
      clock,
      config: config(),
      drivers: [driver],
      eventBus,
      idGenerator: sequence(),
      registry,
      state: testStateOf(registry),
      systemStats: new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 32 * 1024 ** 3,
      }),
    });

    const report = await new Nuke({ executor: engine, registry }).run({ deleteDevices: true });

    expect(registry.snapshot.devices.find((device) => device.id === stalled.id)?.state).toBe(
      "deleted",
    );
    expect(report.deletedDevices).toEqual([stalled.id]);
    expect(driver.calls.filter((call) => call.operation === "destroy")).toEqual([
      expect.objectContaining({ arguments: [expect.objectContaining({ deviceId: "stalled" })] }),
    ]);
    const grant = await engine.request(
      { model: "Phone", osVersion: "1", platform: "android" },
      { ownerId: "agent", requesterId: "agent" },
    );
    expect(grant.device.id).not.toBe(stalled.id);
    expect(registry.snapshot.devices.find((device) => device.id === grant.device.id)?.state).toBe(
      "leased",
    );
  });

  it("with --delete-devices deletes quarantined virtual devices, one waiting for a retry and one stranded", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: sequence(),
    });
    const driver = new FakeDriver({ clock, platform: "ios" });
    driver.setManagedReality({
      devices: ["waiting", "stranded"].map((deviceId) => ({
        address: `${deviceId}-address`,
        deviceId,
        driverData: { fakeDeviceId: deviceId },
        runState: "running" as const,
      })),
      processes: [],
    });
    const quarantined = [];
    for (const deviceId of ["waiting", "stranded"]) {
      const device = await registry.registerDevice({
        driverData: { fakeDeviceId: deviceId },
        driverDeviceId: deviceId,
        provisionDuration: 0,
        spec: { physical: false, model: "Phone", osVersion: "1", platform: "ios" },
      });
      await registry.enterQuarantine(device.id, 31_000, { kind: "delete-failed" });
      quarantined.push(device.id);
    }
    const [waitingId, strandedId] = quarantined;
    await registry.strandQuarantine(strandedId!, 3);
    const engine = createTestEngine({
      ...testComponentWiring({
        clock: clock,
        drivers: [driver],
        eventBus: eventBus,
        registry: registry,
      }),
      clock,
      config: config(),
      drivers: [driver],
      eventBus,
      idGenerator: sequence(),
      registry,
      state: testStateOf(registry),
      systemStats: new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 32 * 1024 ** 3,
      }),
    });
    expect(registry.snapshot.devices).toMatchObject([
      { id: waitingId, state: "quarantined", quarantineNextRetryAt: 31_000 },
      { id: strandedId, state: "quarantined", quarantineAttempts: 3 },
    ]);

    const result = await new Nuke({ executor: engine, registry }).run({ deleteDevices: true });

    expect(result.deletedDevices).toEqual([waitingId, strandedId]);
    expect(registry.snapshot.devices).toMatchObject([
      { id: waitingId, state: "deleted" },
      { id: strandedId, state: "deleted" },
    ]);
    for (const device of registry.snapshot.devices) {
      expect(device).not.toHaveProperty("quarantineAttempts");
      expect(device).not.toHaveProperty("quarantineNextRetryAt");
      expect(device).not.toHaveProperty("quarantinedAt");
    }
    expect(
      driver.calls.filter((call) => call.operation === "destroy").flatMap((call) => call.arguments),
    ).toEqual([
      expect.objectContaining({ deviceId: "waiting" }),
      expect.objectContaining({ deviceId: "stranded" }),
    ]);
  });

  it("waits for a blocked release shutdown before deleting the registry-owned device", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: sequence(),
    });
    const driver = new FakeDriver({
      availableOsVersions: ["1"],
      clock,
      latencyMs: { shutdown: 20 },
      platform: "ios",
    });
    const engine = createTestEngine({
      ...testComponentWiring({
        clock: clock,
        drivers: [driver],
        eventBus: eventBus,
        registry: registry,
      }),
      clock,
      config: config(),
      drivers: [driver],
      eventBus,
      idGenerator: sequence(),
      registry,
      state: testStateOf(registry),
      systemStats: new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 32 * 1024 ** 3,
      }),
    });
    const grant = await engine.request(
      { model: "Phone", osVersion: "1", platform: "ios" },
      { ownerId: "agent", requesterId: "agent" },
    );

    const release = engine.release(grant.lease.id, "explicit");
    await flush();
    expect(registry.snapshot.devices).toMatchObject([{ id: grant.device.id, state: "reclaiming" }]);

    let nukeComplete = false;
    const nuke = engine.nuke(true).then((result) => {
      nukeComplete = true;
      return result;
    });
    await flush();
    expect(nukeComplete).toBe(false);

    clock.advance(20);
    await release;
    await expect(nuke).resolves.toEqual({
      releasedLeaseIds: [],
      removedBaselines: [],
      deletedSeeds: [],
    });
    expect(registry.snapshot.devices).toMatchObject([{ id: grant.device.id, state: "deleted" }]);

    clock.advance(100);
    await flush();
    expect(registry.snapshot.devices).toMatchObject([{ id: grant.device.id, state: "deleted" }]);
    expect(
      registry.snapshot.devices.some(
        (device) => device.state === "ready" || device.state === "shutdown",
      ),
    ).toBe(false);
  });
});

async function flush(): Promise<void> {
  for (let count = 0; count < 100; count += 1) await Promise.resolve();
}

function sequence() {
  let next = 1;
  return { generate: () => `${next++}` };
}

function config(): TestEngineConfig {
  return {
    android: { virtualDevices: true },
    devices: { autoEnroll: false, deletedRetentionMs: 3_600_000 },
    diskPressure: { freeBytesThreshold: 0 },
    ios: { modes: ["slim", "full"], virtualDevices: true },
    health: {
      enabled: true,
      maxConcurrentRecoveries: 1,
      maxRecoveryAttempts: 3,
      probeIntervalMs: 30_000,
      recoveryBackoffMs: 5_000,
      stableObservations: 2,
    },
    stalledTransition: { thresholdMultiplier: 3, minimumThresholdMs: 60_000 },
    idle: { deleteAfterMs: 10, shutdownAfterMs: 5 },
    lease: {
      defaultTtlMs: 60_000,
      maxTtlMs: 3_600_000,
      identity: { ios: "reusable", android: "reusable" },
      requestRetentionMs: 600_000,
      endedIdRetentionMs: 600_000,
      maxRequestRecords: 10_000,
      maxPerRequester: 1,
      endWaitMs: 600_000,
      idleAfterMs: 0,
    },
    capacity: {
      strategy: "resource",
      config: {
        limits: {
          android: { maxDevices: 1, maxRunning: 1 },
          ios: { maxDevices: 1, maxRunning: 1 },
          maxRunning: 1 + 1,
        },
        ramBudget: { androidBytesPerDevice: 1, iosBytesPerDevice: 1 },
      },
    },
    warmPool: {
      enabled: true,
      maxConcurrentBoots: 1,
      refillDelayMs: 0,
      reserveRunning: { android: 0, ios: 0 },
      targets: [],
      quarantine: {
        maxRetries: 3,
        maxRetryBackoffMs: 300_000,
        retryBackoffMs: 30_000,
        retryBackoffMultiplier: 2,
      },
    },
  };
}
