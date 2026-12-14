import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import {
  DeviceOperationClaims,
  DriverCatalog,
  Registry,
  ManagedDeviceLifecycle,
} from "../core/index.js";
import { type Config } from "../core/config/index.js";
import { SerializedDecision } from "../core/domain/index.js";
import {
  BackendNotRunningError,
  type ObservedDevice,
  type ObservedMark,
  type ObservedRunState,
  type VirtualSpec,
} from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { loadTestRegistry } from "../core/testing.js";
import { type DeviceLostReleaser, LeaseHealthMonitor } from "./lease-health-monitor.js";
import { businessEvent } from "../test-support/events.js";

const spec = { physical: false, model: "iPhone 16", osVersion: "26.5", platform: "ios" } as const;
const androidSpec = {
  physical: false,
  model: "Pixel 8",
  osVersion: "35",
  platform: "android",
} as const;

function config(overrides: Partial<Config["health"]> = {}): Pick<Config, "health"> {
  return {
    health: {
      enabled: true,
      maxConcurrentRecoveries: 1,
      maxRecoveryAttempts: 3,
      probeIntervalMs: 30_000,
      recoveryBackoffMs: 5_000,
      stableObservations: 2,
      ...overrides,
    },
  };
}

class RecordingReleaser implements DeviceLostReleaser {
  readonly leaseIds: string[] = [];

  constructor(private readonly registry: Registry) {}

  async releaseDeviceLost(leaseId: string): Promise<void> {
    this.leaseIds.push(leaseId);
    await this.registry.beginRelease(leaseId);
  }
}

async function createHarness(
  healthOverrides: Partial<Config["health"]> = {},
  platform: "ios" | "android" = "ios",
) {
  const clock = new FakeClock(1_000);
  const eventBus = new EventBus(clock);
  const driver = new FakeDriver({
    availableOsVersions: [platform === "ios" ? "26.5" : "35"],
    clock,
    platform,
  });
  let nextId = 1;
  const registry = await loadTestRegistry({
    clock,
    eventBus,
    idGenerator: { generate: () => `${nextId++}` },
  });
  const claims = new DeviceOperationClaims();
  const decisions = new SerializedDecision();
  const catalog = new DriverCatalog([driver]);
  const lifecycle = new ManagedDeviceLifecycle(catalog, registry, decisions, claims, clock);
  const releaser = new RecordingReleaser(registry);
  const monitor = new LeaseHealthMonitor({
    clock,
    config: config(healthOverrides),
    decisions,
    drivers: catalog,
    eventBus,
    lifecycle,
    registry,
    releaser,
  });

  return {
    clock,
    decisions,
    driver,
    eventBus,
    monitor,
    registry,
    get releaseCalls() {
      return releaser.leaseIds;
    },
  };
}

let deviceCounter = 0;

async function seedLeased(
  harness: Awaited<ReturnType<typeof createHarness>>,
  options: {
    readonly driverDeviceId?: string;
    readonly requesterId?: string;
    readonly spec?: VirtualSpec;
  } = {},
) {
  deviceCounter += 1;
  const driverDeviceId = options.driverDeviceId ?? `simlock-${deviceCounter}`;
  const device = await harness.registry.registerDevice({
    driverData: { fakeDeviceId: driverDeviceId },
    driverDeviceId,
    provisionDuration: 0,
    spec: options.spec ?? spec,
  });
  await harness.registry.transitionDevice(
    device.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
  );
  const lease = await harness.registry.createLease({
    deviceId: device.id,
    requesterId: options.requesterId ?? "agent-1",
    ownerId: options.requesterId ?? "agent-1",
    ttlMs: 60_000,
    ttlDeadline: 10_000_000,
  });
  return { device, lease };
}

function observedDevice(
  driverDeviceId: string,
  runState: ObservedRunState,
  mark?: ObservedMark,
): ObservedDevice {
  return {
    address: "",
    deviceId: driverDeviceId,
    driverData: { fakeDeviceId: driverDeviceId },
    runState,
    ...(mark === undefined ? {} : { mark }),
  };
}

async function flush(): Promise<void> {
  for (let count = 0; count < 100; count += 1) {
    await Promise.resolve();
  }
}

function makeReadyCalls(driver: FakeDriver): number {
  return driver.calls.filter((call) => call.operation === "makeReady").length;
}

function listManagedCalls(driver: FakeDriver): number {
  return driver.calls.filter((call) => call.operation === "listManaged").length;
}

function healthEvents(eventBus: EventBus) {
  return eventBus
    .replay()
    .filter(
      (event) =>
        event.event === "device.crash-detected" ||
        event.event === "device.recovered" ||
        event.event === "device.recovery-failed",
    );
}

describe("LeaseHealthMonitor", () => {
  it("never touches a leased device observed running", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "running")],
      processes: [],
    });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();

    expect(makeReadyCalls(harness.driver)).toBe(0);
    expect(harness.registry.snapshot.devices[0]?.state).toBe("leased");
    expect(harness.releaseCalls).toEqual([]);
    expect(healthEvents(harness.eventBus)).toEqual([]);
    harness.monitor.dispose();
  });

  it("observes only leased devices: a ready device the driver reports stopped costs no driver listing and starts no recovery", async () => {
    const harness = await createHarness();
    const device = await harness.registry.registerDevice({
      driverData: { fakeDeviceId: "simlock-idle" },
      driverDeviceId: "simlock-idle",
      provisionDuration: 0,
      spec,
    });
    await harness.registry.transitionDevice(
      device.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
    );
    harness.driver.setManagedReality({
      devices: [observedDevice("simlock-idle", "stopped")],
      processes: [],
    });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();

    expect(listManagedCalls(harness.driver)).toBe(0);
    expect(makeReadyCalls(harness.driver)).toBe(0);
    expect(harness.registry.snapshot.devices[0]?.state).toBe("ready");
    harness.monitor.dispose();
  });

  it("resets the stopped counter on an intervening running reading", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "running")],
      processes: [],
    });
    harness.clock.advance(30_000);
    await flush();

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(0);

    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    harness.monitor.dispose();
  });

  it("transitioning readings neither trigger recovery nor reset a pending stopped count", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "transitioning")],
      processes: [],
    });
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(0);

    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    harness.monitor.dispose();
  });

  it("a successful recovery calls recoverLeased under the right lease, clears recovery markers, and emits crash-detected then recovered", async () => {
    const harness = await createHarness();
    const { device, lease } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();

    const reboots = harness.driver.calls.filter((call) => call.operation === "makeReady");
    expect(reboots).toHaveLength(1);
    expect(reboots[0]?.arguments[0]).toMatchObject({ deviceId: device.driverDeviceId });

    const events = harness.eventBus
      .replay()
      .filter(
        (event) => event.event === "device.crash-detected" || event.event === "device.recovered",
      );
    expect(events.map((event) => event.event)).toEqual([
      "device.crash-detected",
      "device.recovered",
    ]);
    expect(events[0]).toMatchObject({ payload: { deviceId: device.id, leaseId: lease.id } });
    expect(events[1]).toMatchObject({
      payload: { attempts: 1, deviceId: device.id, leaseId: lease.id },
    });

    const recovered = harness.registry.snapshot.devices[0];
    expect(recovered?.state).toBe("leased");
    expect(recovered?.recoveringSince).toBeUndefined();
    expect(recovered?.recoveryAttempts).toBeUndefined();
    harness.monitor.dispose();
  });

  it.each([
    ["ios", spec],
    ["android", androidSpec],
  ] as const)(
    "device.recovered and device.recovery-failed carry the device's own platform, for an %s device",
    async (platform, deviceSpec) => {
      const recovering = await createHarness({}, platform);
      const first = await seedLeased(recovering, { spec: deviceSpec });
      recovering.driver.setManagedReality({
        devices: [observedDevice(first.device.driverDeviceId, "stopped")],
        processes: [],
      });
      recovering.monitor.start();
      recovering.clock.advance(30_000);
      await flush();
      recovering.clock.advance(30_000);
      await flush();

      const failing = await createHarness({}, platform);
      const second = await seedLeased(failing, { spec: deviceSpec });
      failing.driver.setManagedReality({
        devices: [observedDevice(second.device.driverDeviceId, "stopped")],
        processes: [],
      });
      failing.driver.failOn("makeReady", 1, new Error("boom-1"));
      failing.driver.failOn("makeReady", 2, new Error("boom-2"));
      failing.driver.failOn("makeReady", 3, new Error("boom-3"));
      failing.monitor.start();
      for (const step of [30_000, 30_000, 30_000, 5_000, 30_000, 10_000]) {
        failing.clock.advance(step);
        await flush();
      }

      const payloads = [recovering, failing].map(
        (harness) =>
          healthEvents(harness.eventBus).find(
            (event) =>
              event.event === "device.recovered" || event.event === "device.recovery-failed",
          )?.payload,
      );
      expect(payloads).toMatchObject([{ platform }, { platform }]);
      recovering.monitor.dispose();
      failing.monitor.dispose();
    },
  );

  it("emits device.crash-detected once across a retry sequence, not per attempt", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("makeReady", 1, new Error("boom"));

    harness.monitor.start();
    harness.clock.advance(30_000); // tick 1: counter=1
    await flush();
    harness.clock.advance(30_000); // tick 2: counter=2 -> attempt 1 dispatched, fails
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    expect(harness.registry.snapshot.devices[0]?.recoveryAttempts).toBe(1);

    harness.clock.advance(30_000); // tick 3: still stopped -> attempt 2 dispatched, enters backoff
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);

    harness.clock.advance(5_000); // backoff = recoveryBackoffMs * 2 ** (2 - 2)
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(2);

    expect(
      harness.eventBus.replay().filter((event) => event.event === "device.crash-detected"),
    ).toHaveLength(1);
    const recoveredEvents = harness.eventBus
      .replay()
      .filter((event) => event.event === "device.recovered");
    expect(recoveredEvents).toHaveLength(1);
    expect(recoveredEvents[0]).toMatchObject({ payload: { attempts: 2 } });
    harness.monitor.dispose();
  });

  it("gives up after maxRecoveryAttempts failed reboots, emitting device.recovery-failed and releasing the lease exactly once", async () => {
    const harness = await createHarness();
    const { device, lease } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("makeReady", 1, new Error("boom-1"));
    harness.driver.failOn("makeReady", 2, new Error("boom-2"));
    harness.driver.failOn("makeReady", 3, new Error("boom-3"));

    harness.monitor.start();
    harness.clock.advance(30_000); // tick 1: counter=1
    await flush();
    harness.clock.advance(30_000); // tick 2: attempt 1 fails
    await flush();
    harness.clock.advance(30_000); // tick 3: attempt 2 dispatched, backoff 5_000
    await flush();
    harness.clock.advance(5_000); // attempt 2 fires and fails
    await flush();
    harness.clock.advance(30_000); // tick 4: attempt 3 dispatched, backoff 10_000
    await flush();
    harness.clock.advance(10_000); // attempt 3 fires, fails, attempts exhausted -> gives up
    await flush();

    expect(makeReadyCalls(harness.driver)).toBe(3);
    expect(harness.releaseCalls).toEqual([lease.id]);
    const failedEvents = harness.eventBus
      .replay()
      .filter((event) => event.event === "device.recovery-failed");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      payload: {
        attempts: 3,
        deviceId: device.id,
        leaseId: lease.id,
        reason: "attempts-exhausted",
      },
    });
    expect(harness.registry.snapshot.leases).toEqual([]);
    harness.monitor.dispose();
  });

  it("keeps the lease and counts no attempt when the last allowed reboot meets a backend that stopped answering", async () => {
    const harness = await createHarness();
    const { device, lease } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("makeReady", 1, new Error("boom-1"));
    harness.driver.failOn("makeReady", 2, new Error("boom-2"));
    harness.driver.failOn("makeReady", 3, new BackendNotRunningError("android", "redroid"));

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(5_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(10_000);
    await flush();

    expect(makeReadyCalls(harness.driver)).toBe(3);
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.registry.snapshot.leases.map((record) => record.id)).toEqual([lease.id]);
    expect(
      harness.eventBus.replay().filter((event) => event.event === "device.recovery-failed"),
    ).toEqual([]);
    expect(harness.registry.snapshot.devices.find((d) => d.id === device.id)).toMatchObject({
      recoveryAttempts: 2,
    });
    harness.monitor.dispose();
  });

  it("counts a wait that lands while a tick is still listing by the attempts the registry holds, so two failed reboots do not end the lease", async () => {
    const harness = await createHarness();
    const { device, lease } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("makeReady", 1, new Error("boom-1"));
    harness.driver.failOn("makeReady", 2, new Error("boom-2"));
    const makeReady = harness.driver.makeReady.bind(harness.driver);
    let makeReadyCount = 0;
    let rejectThird: () => void = () => undefined;
    harness.driver.makeReady = async (...args: Parameters<typeof makeReady>) => {
      makeReadyCount += 1;
      if (makeReadyCount === 3) {
        await new Promise<void>((resolve) => {
          rejectThird = resolve;
        });
        throw new BackendNotRunningError("android", "redroid");
      }
      return makeReady(...args);
    };
    const listManaged = harness.driver.listManaged.bind(harness.driver);
    let listCount = 0;
    let releaseListing: () => void = () => undefined;
    harness.driver.listManaged = async () => {
      listCount += 1;
      if (listCount === 5) {
        await new Promise<void>((resolve) => {
          releaseListing = resolve;
        });
      }
      return listManaged();
    };

    harness.monitor.start();
    for (const step of [30_000, 30_000, 30_000, 5_000, 30_000, 10_000]) {
      harness.clock.advance(step);
      await flush();
    }
    expect(makeReadyCount).toBe(3);
    harness.clock.advance(30_000);
    await flush();
    expect(listCount).toBe(5);

    rejectThird();
    await flush();
    releaseListing();
    await flush();

    expect(harness.releaseCalls).toEqual([]);
    expect(harness.registry.snapshot.leases.map((record) => record.id)).toEqual([lease.id]);
    expect(
      harness.eventBus.replay().filter((event) => event.event === "device.recovery-failed"),
    ).toEqual([]);
    harness.monitor.dispose();
  });

  it("gives up a device absent from driver reality after stableObservations ticks, but not on a single absent reading", async () => {
    const harness = await createHarness();
    const { device, lease } = await seedLeased(harness);
    harness.driver.setManagedReality({ devices: [], processes: [] });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.registry.snapshot.devices[0]?.state).toBe("leased");

    harness.clock.advance(30_000);
    await flush();
    expect(harness.releaseCalls).toEqual([lease.id]);
    const failedEvents = harness.eventBus
      .replay()
      .filter((event) => event.event === "device.recovery-failed");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      payload: {
        attempts: 0,
        deviceId: device.id,
        error: "",
        leaseId: lease.id,
        reason: "device-missing",
      },
    });
    harness.monitor.dispose();
  });

  it("gives up for provenance drift only while running; the same drift while stopped follows the crash path instead", async () => {
    const harness = await createHarness();
    const { device: runningDevice, lease: runningLease } = await seedLeased(harness, {
      driverDeviceId: "simlock-running",
    });
    const { device: stoppedDevice } = await seedLeased(harness, {
      driverDeviceId: "simlock-stopped",
      requesterId: "agent-2",
    });
    const drift: ObservedMark = { durable: "tok-a", erasable: undefined, erasableReadable: true };

    harness.driver.setManagedReality({
      devices: [
        observedDevice("simlock-running", "running", drift),
        observedDevice("simlock-stopped", "stopped", drift),
      ],
      processes: [],
    });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();

    expect(harness.releaseCalls).toEqual([runningLease.id]);
    const failedEvents = harness.eventBus
      .replay()
      .filter((event) => event.event === "device.recovery-failed");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      payload: { deviceId: runningDevice.id, error: "erased", reason: "provenance-drift" },
    });
    expect(makeReadyCalls(harness.driver)).toBe(0);

    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    expect(
      harness.registry.snapshot.devices.find((candidate) => candidate.id === stoppedDevice.id)
        ?.state,
    ).toBe("leased");
    harness.monitor.dispose();
  });

  it("a leased simulator the driver found running without its sandbox loses its lease as unsandboxed, with no recovery attempt; sandboxed and unmarked ones are kept", async () => {
    const harness = await createHarness();
    const bare = await seedLeased(harness, { driverDeviceId: "simlock-bare" });
    await seedLeased(harness, { driverDeviceId: "simlock-sandboxed", requesterId: "agent-2" });
    await seedLeased(harness, { driverDeviceId: "simlock-unmarked", requesterId: "agent-3" });
    harness.driver.setManagedReality({
      devices: [
        { ...observedDevice("simlock-bare", "running"), sandboxed: false },
        { ...observedDevice("simlock-sandboxed", "running"), sandboxed: true },
        observedDevice("simlock-unmarked", "running"),
      ],
      processes: [],
    });

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();

    expect(harness.releaseCalls).toEqual([bare.lease.id]);
    const events = healthEvents(harness.eventBus);
    expect(events.map((event) => event.event)).toEqual(["device.recovery-failed"]);
    expect(events[0]).toMatchObject({
      payload: { attempts: 0, deviceId: bare.device.id, reason: "unsandboxed" },
    });
    expect(makeReadyCalls(harness.driver)).toBe(0);
    harness.monitor.dispose();
  });

  it.each([
    ["a backend the listing reports unreadable", ["redroid"], ["avd"]],
    ["no backend unreadable", [], ["redroid", "avd"]],
  ] as const)(
    "skips the devices of a backend the platform driver reports unreadable and judges the others as usual: %s",
    async (_name, unreadableBackends, releasedBackends) => {
      const harness = await createHarness({}, "android");
      const leases = new Map<string, string>();
      for (const backend of ["redroid", "avd"]) {
        const { lease } = await seedLeased(harness, {
          driverDeviceId: `simlock-${backend}`,
          requesterId: `agent-${backend}`,
          spec: { ...androidSpec, backend },
        });
        leases.set(backend, lease.id);
      }
      harness.driver.setManagedReality({ devices: [], processes: [], unreadableBackends });

      harness.monitor.start();
      harness.clock.advance(30_000);
      await flush();
      harness.clock.advance(30_000);
      await flush();

      expect([...harness.releaseCalls].sort()).toEqual(
        releasedBackends.map((backend) => leases.get(backend)).sort(),
      );
      harness.monitor.dispose();
    },
  );

  it("a listManaged failure causes no recovery and no lease loss this tick", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("listManaged", 1, new Error("adb not found"));

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();

    expect(makeReadyCalls(harness.driver)).toBe(0);
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.registry.snapshot.devices[0]?.state).toBe("leased");
    expect(healthEvents(harness.eventBus)).toEqual([]);

    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    harness.monitor.dispose();
  });

  it("caps concurrent recoveries at maxConcurrentRecoveries, dispatching one reboot for two crashed devices", async () => {
    const harness = await createHarness({ maxConcurrentRecoveries: 1 });
    await seedLeased(harness, { driverDeviceId: "simlock-a" });
    await seedLeased(harness, { driverDeviceId: "simlock-b", requesterId: "agent-2" });

    harness.driver.setManagedReality({
      devices: [observedDevice("simlock-a", "stopped"), observedDevice("simlock-b", "stopped")],
      processes: [],
    });
    harness.driver.hangMakeReady();

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();

    expect(makeReadyCalls(harness.driver)).toBe(1);

    harness.driver.releaseMakeReady();
    await flush();
    harness.monitor.dispose();
  });

  it("keeps ticking on schedule for other devices while a slow recovery stays in flight, without double-dispatching it", async () => {
    const harness = await createHarness();
    await seedLeased(harness, { driverDeviceId: "simlock-hung" });
    const { device: healthyDevice } = await seedLeased(harness, {
      driverDeviceId: "simlock-healthy",
      requesterId: "agent-2",
    });

    harness.driver.setManagedReality({
      devices: [
        observedDevice("simlock-hung", "stopped"),
        observedDevice("simlock-healthy", "running"),
      ],
      processes: [],
    });
    harness.driver.hangMakeReady();

    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
    expect(listManagedCalls(harness.driver)).toBe(2);

    harness.clock.advance(30_000);
    await flush();
    harness.clock.advance(30_000);
    await flush();

    expect(listManagedCalls(harness.driver)).toBe(4);
    expect(makeReadyCalls(harness.driver)).toBe(1);
    expect(
      harness.registry.snapshot.devices.find((candidate) => candidate.id === healthyDevice.id)
        ?.state,
    ).toBe("leased");

    harness.driver.releaseMakeReady();
    await flush();
    harness.monitor.dispose();
  });

  it("performs no driver calls when health.enabled is false", async () => {
    const harness = await createHarness({ enabled: false });
    await seedLeased(harness);
    harness.driver.setManagedReality({ devices: [], processes: [] });

    harness.monitor.start();
    harness.clock.advance(10_000_000);
    await flush();

    expect(harness.driver.calls).toEqual([]);
    harness.monitor.dispose();
  });

  it("dispose() cancels the tick timer and any pending backoff timer", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.driver.failOn("makeReady", 1, new Error("boom"));

    harness.monitor.start();
    harness.clock.advance(30_000); // tick 1
    await flush();
    harness.clock.advance(30_000); // tick 2: attempt 1 dispatched, fails
    await flush();
    harness.clock.advance(30_000); // tick 3: attempt 2 dispatched, enters backoff -- pending timer
    await flush();

    expect(harness.clock.pendingTimerCount).toBeGreaterThan(0);

    harness.monitor.dispose();
    expect(harness.clock.pendingTimerCount).toBe(0);

    harness.clock.advance(1_000_000);
    await flush();
    expect(makeReadyCalls(harness.driver)).toBe(1);
  });

  it("settle() waits for a tick running when the monitor is disposed, and that tick starts no recovery", async () => {
    const harness = await createHarness();
    const { device } = await seedLeased(harness);
    harness.driver.setManagedReality({
      devices: [observedDevice(device.driverDeviceId, "stopped")],
      processes: [],
    });
    harness.monitor.start();
    harness.clock.advance(30_000);
    await flush();
    // why: holds tick 2 on its observation so the monitor is disposed while that tick runs.
    const listManaged = harness.driver.listManaged.bind(harness.driver);
    let release: () => void = () => undefined;
    harness.driver.listManaged = async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return listManaged();
    };
    harness.clock.advance(30_000);
    await flush();

    harness.monitor.dispose();
    let settled = false;
    const settling = harness.monitor.settle().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);

    release();
    await settling;
    expect(settled).toBe(true);
    expect(makeReadyCalls(harness.driver)).toBe(0);
  });
});
