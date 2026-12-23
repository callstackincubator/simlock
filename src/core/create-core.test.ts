import { describe, expect, it, vi } from "vitest";

import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { JsonLinesLogger, type Logger, MemoryLogSink } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { buildCapacityFigures } from "./capacity/index.js";
import { type Core, createCore, StartupRead } from "./index.js";
import { type Config, type ConfigOverrides, loadConfig } from "./config/index.js";
import {
  type DriverRejection,
  DriverCrashError,
  type PrerequisiteCheck,
} from "../driver-api/index.js";
import { type FakePhysicalDevice, FakeDriver } from "../driver-api/testing.js";
import { ReclaimCoordinator } from "./reclaim-coordinator.js";
import { loadTestRegistry, testComponentWiring, testStateOf } from "./testing.js";
import { WarmPool } from "./warm-pool/index.js";
import { businessEvent } from "../test-support/events.js";

async function build(
  options: {
    readonly logger?: Logger;
    readonly fresh?: boolean;
    readonly driverRejections?: readonly DriverRejection[];
    readonly prerequisiteChecks?: readonly PrerequisiteCheck[];
    readonly warmTargets?: Config["warmPool"]["targets"];
    readonly physicalDevices?: readonly FakePhysicalDevice[];
    readonly overrides?: ConfigOverrides;
    readonly sink?: MemoryLogSink;
    readonly withAndroid?: boolean;
    readonly refusedDrivers?: Parameters<typeof createCore>[0]["refusedDrivers"];
    /** why: a host with no iOS driver at all, as a Windows or Linux worker (#1689). */
    readonly androidOnly?: boolean;
    readonly backendBytesPerDevice?: Readonly<Record<string, number>>;
  } = {},
) {
  const clock = new FakeClock(1_000);
  const logger =
    options.logger ??
    (options.sink === undefined ? undefined : new JsonLinesLogger({ sink: options.sink, clock }));
  const eventBus = new EventBus(clock);
  const driver = new FakeDriver({
    availableOsVersions: ["1"],
    clock,
    ...(options.physicalDevices === undefined ? {} : { physicalDevices: options.physicalDevices }),
    platform: "ios",
  });
  const androidDriver = new FakeDriver({ clock, platform: "android" });
  const drivers =
    options.androidOnly === true
      ? [androidDriver]
      : options.withAndroid === true
        ? [driver, androidDriver]
        : [driver];
  const filesystem = new MemoryFilesystem();
  const systemStats = new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 });
  let next = 1;
  const registry = await loadTestRegistry({
    clock,
    eventBus,
    idGenerator: { generate: () => `${next++}` },
    ...(options.fresh === true
      ? { leaseIdentity: { android: "fresh", ios: "fresh" } as const }
      : {}),
  });
  const core = createCore({
    clock,
    config: withWarmTargets(
      await loadConfig({
        filesystem,
        systemStats,
        ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
      }),
      options.warmTargets,
    ),
    drivers,
    driverRejections: options.driverRejections,
    refusedDrivers: options.refusedDrivers,
    eventBus,
    logger,
    prerequisiteChecks: options.prerequisiteChecks,
    registry,
    state: testStateOf(registry),
    systemStats,
    ...(options.backendBytesPerDevice === undefined
      ? {}
      : { backendBytesPerDevice: options.backendBytesPerDevice }),
    ...testComponentWiring({ clock, drivers, eventBus, registry }),
  });
  return { androidDriver, clock, core, driver, eventBus, registry };
}

function withWarmTargets(
  config: Config,
  targets: Config["warmPool"]["targets"] | undefined,
): Config {
  return targets === undefined
    ? config
    : { ...config, warmPool: { ...config.warmPool, enabled: true, targets } };
}

/** A lease the registry has just begun releasing: the device is `reclaiming`, the reclaim not yet run. */
async function releasedLease(
  { driver, registry }: Awaited<ReturnType<typeof build>>,
  options: { readonly deferReclaim?: boolean } = {},
) {
  const spec = { physical: false, model: "Phone", osVersion: "1", platform: "ios" } as const;
  const provisioned = await driver.provision(spec);
  const device = await registry.registerDevice({
    driverData: provisioned.driverData,
    driverDeviceId: provisioned.deviceId,
    provisionDuration: 0,
    spec,
  });
  await registry.transitionDevice(
    device.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
  );
  const lease = await registry.createLease({
    deviceId: device.id,
    ownerId: "agent",
    requesterId: "agent",
    ttlDeadline: 61_000,
    ttlMs: 60_000,
  });
  return { device, released: await registry.beginRelease(lease.id, options) };
}

function ports(order: string[] = []): Parameters<Core["connect"]>[0] {
  return {
    leaseExpirer: {
      expire: async (leaseId) => void order.push(`leaseExpirer.expire:${leaseId}`),
    },
    leaseMaintenance: {
      acquisition: {
        beginMaintenance: async () => void order.push("acquisition.begin"),
        endMaintenance: async () => void order.push("acquisition.end"),
      },
      leases: {
        beginMaintenance: async () => void order.push("leases.begin"),
        endMaintenance: async () => void order.push("leases.end"),
        releaseAllDuringMaintenance: async (reason) => {
          order.push(`leases.releaseAll:${reason}`);
          return ["lse_1"];
        },
      },
    },
    leaseSave: {
      releaseToSave: async (_leaseId, save) => save(await Promise.reject(new Error("unused"))),
    },
    notifyAvailability: () => void order.push("notifyAvailability"),
    warmPoolDemand: {
      maintenanceActive: false,
      resolve: async () => ({ message: "no driver", refusal: "no-driver" }),
      waitingDemand: () => [],
      defaultMode: () => "full",
    },
  };
}

describe("createCore", () => {
  it("nuke for refused iOS deletes the reclaiming simulator record and retries a saved baseline source it could not delete", async () => {
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({ availableOsVersions: ["1"], clock, platform: "ios" });
    const harness = await build({ androidOnly: true, refusedDrivers: [driver] });
    const { core, registry } = harness;
    const { device } = await releasedLease({ ...harness, driver });
    const baseline = {
      id: "src-checkout",
      kind: "baseline",
      model: "Phone",
      osVersion: "1",
    } as const;
    driver.setSources([baseline]);
    testStateOf(registry)
      .database.prepare(
        "INSERT INTO baselines (name, version, platform, model, os_version, mode, saved_at, source_id) VALUES ('checkout', 1, 'ios', 'Phone', '1', 'full', '2026-12-17T00:00:00.000Z', ?)",
      )
      .run(baseline.id);
    core.connect(ports());

    expect(registry.snapshot.virtualDevices).toContainEqual(
      expect.objectContaining({ id: device.id, state: "reclaiming" }),
    );
    driver.failOn("revalidateRoot", 2, new Error("root proof failed"));
    expect(await core.nuke.nuke(true, "ios")).toMatchObject({ removedBaselines: [] });
    expect(driver.calls.some((call) => call.operation === "destroySource")).toBe(false);

    expect(registry.snapshot.virtualDevices).toContainEqual(
      expect.objectContaining({ id: device.id, state: "deleted" }),
    );
    expect((await driver.listManaged()).devices).toEqual([]);
    expect(await driver.listSources()).toEqual([baseline]);

    driver.failOn("destroySource", 1, new Error("source delete failed"));
    expect(await core.nuke.nuke(true, "ios")).toMatchObject({ removedBaselines: [] });
    expect(await driver.listSources()).toEqual([baseline]);

    expect(await core.nuke.nuke(true, "ios")).toMatchObject({ removedBaselines: ["checkout"] });
    expect(await driver.listSources()).toEqual([]);
    expect(await core.baselines.list()).toEqual([]);
  });

  it("calling nuke before connect throws an error naming the missing port", async () => {
    const { core } = await build();

    await expect(core.nuke.nuke(false)).rejects.toMatchObject({
      name: "CorePortMissingError",
      message: 'A core service was called before connect() supplied the "leaseMaintenance" port',
    });
  });

  it("a reclaim before connect throws an error naming the availability port it notifies", async () => {
    const harness = await build();
    const { released } = await releasedLease(harness);

    await expect(harness.core.reclaim.reclaim(released)).rejects.toMatchObject({
      name: "CorePortMissingError",
      message: 'A core service was called before connect() supplied the "notifyAvailability" port',
    });
  });

  it("enrolling a physical device before connect succeeds, and after connect tells the ready port its id", async () => {
    const phone: FakePhysicalDevice = {
      apps: [],
      class: "phone",
      ids: ["UDID-1"],
      model: "iPhone 15 Pro",
      osVersion: "18.4",
    };
    const before = await build({ physicalDevices: [phone] });
    await expect(before.core.enrollment.add("ios", "UDID-1")).resolves.toBeDefined();

    const after = await build({ physicalDevices: [phone] });
    const ready: string[] = [];
    after.core.connect({ ...ports(), physicalDeviceReady: (id) => void ready.push(id) });
    const result = await after.core.enrollment.add("ios", "UDID-1");

    expect(ready).toEqual([(result as unknown as { device: { id: string } }).device.id]);
  });

  it("after connect, nuke fences acquisition, then release, releases every lease, and lifts both fences in reverse", async () => {
    const { core } = await build();
    const order: string[] = [];
    core.connect(ports(order));

    const result = await core.nuke.nuke(false);

    expect(result).toEqual({
      releasedLeaseIds: ["lse_1"],
      removedBaselines: [],
      deletedSeeds: [],
    });
    expect(order).toEqual([
      "acquisition.begin",
      "leases.begin",
      "leases.releaseAll:killed",
      "leases.end",
      "acquisition.end",
    ]);
  });

  it("after connect, a release tells acquisition twice: running capacity is free, then the spent device is deleted", async () => {
    const harness = await build();
    const { device, released } = await releasedLease(harness);
    const order: string[] = [];
    harness.core.connect(ports(order));

    await harness.core.reclaim.reclaim(released);

    expect(order).toEqual(["notifyAvailability", "notifyAvailability"]);
    expect(harness.registry.snapshot.devices).toMatchObject([{ id: device.id, state: "deleted" }]);
  });

  it("doctor reports no finding on an empty registry when core was given no rejections and no checks", async () => {
    const { core } = await build();

    const report = await core.doctor.reconcile({ prerequisites: true });

    expect(report.findings).toEqual([]);
  });

  it("doctor reports the driver rejections core was given", async () => {
    const { core } = await build({
      driverRejections: [
        {
          event: "driver.root-rejected",
          payload: { platform: "android", reason: "missing-marker", root: "/Devices" },
          platform: "android",
          reason: "missing-marker",
          summary: "Refusing the android device root /Devices: it carries no marker",
        },
      ],
    });

    const report = await core.doctor.reconcile();

    expect(report.findings).toMatchObject([{ kind: "driver-unavailable", platform: "android" }]);
  });

  it("doctor reports a warm target the last pass found no runtime for, from the pool core itself keeps", async () => {
    const { core } = await build({
      warmTargets: [{ count: 1, model: "iPhone 17", osVersion: "27.0", platform: "ios" }],
    });
    core.connect({
      ...ports(),
      warmPoolDemand: {
        maintenanceActive: false,
        resolve: async () => ({ message: "iOS 27.0 is not installed", refusal: "runtime-missing" }),
        waitingDemand: () => [],
        defaultMode: () => "full",
      },
    });
    await core.passWarmPool();

    const report = await core.doctor.reconcile();

    expect(report.findings).toMatchObject([
      {
        kind: "warm-pool-target-unreachable",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "run simlock component install ios 27.0",
      },
    ]);
  });

  it("the warm pool takes the mode a target with none of its own has from the connected port", async () => {
    const { core } = await build({
      warmTargets: [{ count: 1, model: "iPhone 17", platform: "ios" }],
    });
    core.connect({
      ...ports(),
      warmPoolDemand: {
        maintenanceActive: false,
        resolve: async () => ({ message: "no driver", refusal: "no-driver" }),
        waitingDemand: () => [],
        defaultMode: (platform) => (platform === "ios" ? "slim" : "full"),
      },
    });

    await core.passWarmPool();

    expect(core.warmPoolReader.figures().targets).toMatchObject([
      { mode: "slim", model: "iPhone 17" },
    ]);
  });

  it("doctor reports warm targets that add up to more than core's own running limit", async () => {
    const { core } = await build({
      warmTargets: [{ count: 1_000, model: "iPhone 17", platform: "ios" }],
    });
    core.connect(ports());

    const report = await core.doctor.reconcile();

    expect(report.findings).toMatchObject([
      { kind: "warm-pool-target-unreachable", platform: "ios", reason: "over-limit" },
      { kind: "warm-pool-target-unreachable", reason: "over-limit", target: "all targets" },
    ]);
  });

  it("doctor asks for a daemon restart on a platform whose prerequisites hold but whose driver core was not given", async () => {
    const { core } = await build({
      prerequisiteChecks: [{ check: async () => [], platform: "android" }],
    });

    const report = await core.doctor.reconcile({ prerequisites: true });

    expect(report.findings).toMatchObject([
      { kind: "prerequisite-missing", platform: "android", prerequisite: "daemon-restart" },
    ]);
  });

  it("doctor marks a foreign state change only once the decision section is free", async () => {
    const { core, driver, registry } = await build();
    const spec = { physical: false, model: "Phone", osVersion: "1", platform: "ios" } as const;
    const provisioned = await driver.provision(spec);
    const device = await registry.registerDevice({
      driverData: provisioned.driverData,
      driverDeviceId: provisioned.deviceId,
      provisionDuration: 0,
      spec,
    });
    await registry.transitionDevice(
      device.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
    );
    await registry.createLease({
      deviceId: device.id,
      ownerId: "agent",
      requesterId: "agent",
      ttlDeadline: 500_000,
      ttlMs: 60_000,
    });
    driver.setManagedReality({
      devices: [
        {
          address: provisioned.deviceId,
          deviceId: provisioned.deviceId,
          driverData: provisioned.driverData,
          runState: "stopped",
        },
      ],
      processes: [],
    });
    let open!: () => void;
    const held = core.decisions.run(
      () =>
        new Promise<void>((resolve) => {
          open = resolve;
        }),
    );

    const reconciled = core.doctor.reconcile();
    await new Promise((resolve) => setImmediate(resolve));
    expect(registry.snapshot.devices[0]?.foreignStateDetectedAt).toBeUndefined();
    open();
    await held;
    await reconciled;

    expect(registry.snapshot.devices[0]?.foreignStateDetectedAt).toBe(1_000);
  });

  it("doctor expires a lease past its deadline through the connected leaseExpirer port", async () => {
    const { core, driver, registry } = await build();
    const spec = { physical: false, model: "Phone", osVersion: "1", platform: "ios" } as const;
    const provisioned = await driver.provision(spec);
    const device = await registry.registerDevice({
      driverData: provisioned.driverData,
      driverDeviceId: provisioned.deviceId,
      provisionDuration: 0,
      spec,
    });
    await registry.transitionDevice(
      device.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
    );
    const lease = await registry.createLease({
      deviceId: device.id,
      ownerId: "agent",
      requesterId: "agent",
      ttlDeadline: 500,
      ttlMs: 60_000,
    });
    const order: string[] = [];
    core.connect(ports(order));

    await core.doctor.reconcile({ fix: true });

    expect(order).toEqual([`leaseExpirer.expire:${lease.id}`]);
  });

  it("converge restores the quarantine state once, and dispose disposes the quarantine only when called", async () => {
    const { core } = await build();
    core.connect(ports());
    const restore = vi.spyOn(core.quarantine, "restore");
    const dispose = vi.spyOn(core.quarantine, "dispose");

    await core.converge(await core.readStartup());
    expect(restore).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();

    core.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("converge lists each driver's sources once, and goes on after logging a driver whose read failed", async () => {
    const sink = new MemoryLogSink();
    const { androidDriver, core, driver } = await build({ sink, withAndroid: true });
    core.connect(ports());
    driver.failOn("listSources", 1, new Error("catalog unreadable"));

    await expect(core.converge(await core.readStartup())).resolves.toBeUndefined();

    for (const each of [driver, androidDriver]) {
      expect(each.calls.filter((call) => call.operation === "listSources")).toHaveLength(1);
    }
    expect(JSON.stringify(sink.records)).toContain("catalog unreadable");
  });

  it("converge shuts down and deletes a released device whose wipe was deferred, instead of wiping it", async () => {
    const harness = await build();
    const { released } = await releasedLease(harness, { deferReclaim: true });
    harness.core.connect(ports());

    await harness.core.converge(await harness.core.readStartup());
    await harness.core.settle();

    const operations = harness.driver.calls.map((call) => call.operation);
    expect(operations).toContain("destroy");
    expect(operations).not.toContain("reclaim");
    expect(harness.registry.snapshot.devices[0]?.state).toBe("deleted");
    expect(harness.core.claimReader.isClaimed(released.device.id)).toBe(false);
  });

  describe("startup's deletion of an unsandboxed device", () => {
    async function unsandboxedReady() {
      const sink = new MemoryLogSink();
      const harness = await build({ sink });
      const spec = { physical: false, model: "Phone", osVersion: "1", platform: "ios" } as const;
      const provisioned = await harness.driver.provision(spec);
      const device = await harness.registry.registerDevice({
        driverData: provisioned.driverData,
        driverDeviceId: provisioned.deviceId,
        provisionDuration: 0,
        spec,
      });
      await harness.registry.transitionDevice(device.id, "ready", {
        event: "device.ready",
        payload: { bootDuration: 0, deviceId: device.id },
      });
      harness.core.connect(ports());
      const read = new StartupRead(
        new Map([
          [
            "ios",
            {
              devices: [
                {
                  address: provisioned.address,
                  deviceId: provisioned.deviceId,
                  driverData: provisioned.driverData,
                  runState: "running",
                  sandboxed: false,
                },
              ],
              processes: [],
            },
          ],
        ]),
      );
      return { ...harness, device, read, sink };
    }

    it("shuts a ready device down and destroys it, both for the initiator unsandboxed", async () => {
      const harness = await unsandboxedReady();
      await harness.core.converge(harness.read);

      expect(harness.driver.calls.map((call) => call.operation)).toEqual(
        expect.arrayContaining(["shutdown", "destroy"]),
      );
      expect(harness.registry.snapshot.devices[0]?.state).toBe("deleted");
      expect(
        harness.eventBus
          .replay()
          .filter((event) => event.event === "device.shutdown" || event.event === "device.deleted")
          .map((event) => (event.payload as { initiator?: string }).initiator),
      ).toEqual(["unsandboxed", "unsandboxed"]);
    });

    it("logs a failed shutdown and lets the start go on, the device still ready", async () => {
      const harness = await unsandboxedReady();
      harness.driver.failOn("shutdown", 1, new Error("simctl shutdown failed"));

      await expect(harness.core.converge(harness.read)).resolves.toBeUndefined();

      expect(harness.registry.snapshot.devices[0]?.state).toBe("ready");
      expect(JSON.stringify(harness.sink.records)).toContain("simctl shutdown failed");
    });
  });

  it("settle awaits the deferred wipes before the warm pool, because a wipe's commit can start a pass", async () => {
    const harness = await build();
    harness.core.connect(ports());
    const order: string[] = [];
    vi.spyOn(ReclaimCoordinator.prototype, "settle").mockImplementation(async () => {
      order.push("reclaim");
    });
    vi.spyOn(WarmPool.prototype, "settle").mockImplementation(async () => {
      order.push("warm pool");
    });

    try {
      await harness.core.settle();
      expect(order).toEqual(["reclaim", "warm pool"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe("startup's quarantine restore", () => {
    async function quarantinedDevice(options: { readonly platformReadable: boolean }) {
      const harness = await build();
      if (!options.platformReadable) {
        harness.driver.failOn("listManaged", 1, new DriverCrashError("cannot list"));
      }
      // A device whose release-time purge failed in a previous process, its retry already due.
      const { released } = await releasedLease(harness);
      await harness.registry.enterQuarantine(released.device.id, 0, { kind: "purge-failed" });
      harness.core.connect(ports());
      await harness.core.converge(await harness.core.readStartup());
      // Lets a retry timer that converge armed fire.
      harness.clock.advance(1);
      await new Promise((resolve) => setImmediate(resolve));
      const retries = harness.driver.calls.filter((call) => call.operation === "destroy");
      return { ...harness, retries };
    }

    it("re-arms the retry of a quarantined device on a platform the read could list", async () => {
      const { retries } = await quarantinedDevice({ platformReadable: true });

      expect(retries).toHaveLength(1);
    });

    it("leaves a quarantined device on a platform the read could not list alone: no retry runs", async () => {
      const { retries } = await quarantinedDevice({ platformReadable: false });

      expect(retries).toHaveLength(0);
    });
  });

  it("resumeBackend runs startup's four steps for that backend's devices only: a lease ended in the outage is reclaimed, a quarantined device retried, another backend's untouched, and a second call does nothing more", async () => {
    const harness = await build({ androidOnly: true });
    const spec = (backend: string) =>
      ({ physical: false, model: "Phone", osVersion: "1", platform: "android", backend }) as const;
    const releasedOn = async (backend: string) => {
      const provisioned = await harness.androidDriver.provision(spec(backend));
      const device = await harness.registry.registerDevice({
        driverData: provisioned.driverData,
        driverDeviceId: provisioned.deviceId,
        provisionDuration: 0,
        spec: spec(backend),
      });
      await harness.registry.transitionDevice(
        device.id,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
      );
      const lease = await harness.registry.createLease({
        deviceId: device.id,
        ownerId: "agent",
        requesterId: "agent",
        ttlDeadline: 61_000,
        ttlMs: 60_000,
      });
      await harness.registry.beginRelease(lease.id);
      return device.id;
    };
    const ended = await releasedOn("redroid");
    const quarantined = await releasedOn("redroid");
    await harness.registry.enterQuarantine(quarantined, 0, { kind: "purge-failed" });
    const other = await releasedOn("avd");
    harness.core.connect(ports());
    const stateOf = (id: string) =>
      harness.registry.snapshot.devices.find((device) => device.id === id)?.state;
    const settle = async () => {
      harness.clock.advance(1);
      await new Promise((resolve) => setImmediate(resolve));
    };

    await harness.core.resumeBackend("android", "redroid");
    await settle();

    expect([ended, quarantined, other].map(stateOf)).toEqual(["deleted", "deleted", "reclaiming"]);
    const operations = () =>
      harness.androidDriver.calls
        .map((call) => call.operation)
        .filter((operation) => operation !== "listManaged");
    const before = operations();
    await harness.core.resumeBackend("android", "redroid");
    await settle();
    expect(operations()).toEqual(before);
  });

  it("logs a spent device it cannot delete at startup and keeps going, leaving the device shut down", async () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(0), level: "debug", sink });
    const harness = await build({ fresh: true, logger });
    harness.driver.failOn("destroy", 1, new DriverCrashError("cannot delete"));
    // A fresh device whose lease ended and whose previous process stopped before deleting it.
    const { device, released } = await releasedLease(harness);
    await harness.registry.completeReclaimWithoutPurge(released.device.id);
    harness.core.connect(ports());

    await harness.core.converge(await harness.core.readStartup());

    expect(
      sink.records.filter((record) => record.message === "startup delete of a spent device failed"),
    ).toMatchObject([{ level: "error", fields: { deviceId: device.id, error: "cannot delete" } }]);
    expect(harness.registry.snapshot.devices).toMatchObject([{ id: device.id, state: "shutdown" }]);
  });

  it("logs an orphan device the doctor cannot purge, under driverDeviceId, through the logger createCore was given", async () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(0), level: "debug", sink });
    const { core, driver } = await build({ logger });
    driver.setManagedReality({
      devices: [
        {
          address: "orphan-address",
          deviceId: "orphan-1",
          driverData: { fakeDeviceId: "orphan-1" },
          runState: "stopped",
        },
      ],
      processes: [],
    });
    driver.failOn("destroy", 1, new DriverCrashError("cannot purge"));
    core.connect(ports());

    await core.doctor.reconcile({ purgeOrphans: true });

    expect(
      sink.records.filter((record) => record.message === "Could not purge orphan device"),
    ).toMatchObject([
      {
        level: "error",
        fields: { driverDeviceId: "orphan-1", platform: "ios", reason: "cannot purge" },
      },
    ]);
    expect(
      sink.records.find((record) => record.message === "Could not purge orphan device")?.fields,
    ).not.toHaveProperty("deviceId");
  });

  it("keeps going when a spent device cannot be deleted at startup and no logger was given", async () => {
    const harness = await build({ fresh: true });
    harness.driver.failOn("destroy", 1, new DriverCrashError("cannot delete"));
    const { device, released } = await releasedLease(harness);
    await harness.registry.completeReclaimWithoutPurge(released.device.id);
    harness.core.connect(ports());

    await expect(harness.core.converge(await harness.core.readStartup())).resolves.toBeUndefined();

    expect(harness.registry.snapshot.devices).toMatchObject([{ id: device.id, state: "shutdown" }]);
  });

  describe("the warm pool over budget with a device on a platform that has no driver", () => {
    // why: one tick plus a second, because a failed shutdown pauses its device for exactly a
    // tick; advancing to the tick's end or less would let a pass decline the proposal without
    // acting on it at all.
    const PAST_A_TICK = 31_000;

    async function overBudgetWithARefusedPlatformsDeviceFirst() {
      const sink = new MemoryLogSink();
      const rig = await build({
        overrides: {
          capacity: { config: { maxRunning: 1 }, strategy: "fixed" },
          warmPool: { enabled: true },
        },
        sink,
      });
      rig.core.connect(ports());

      const ghost = await rig.registry.registerDevice({
        driverData: { fakeDeviceId: "ghost-android" },
        driverDeviceId: "ghost-android",
        provisionDuration: 0,
        spec: { model: "Pixel 8", osVersion: "35", physical: false, platform: "android" },
      });
      await rig.registry.transitionDevice(
        ghost.id,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId: ghost.id }),
      );
      rig.clock.advance(1_000);

      const bootable = await rig.driver.provision({
        model: "Phone",
        osVersion: "1",
        physical: false,
        platform: "ios",
      });
      const idle = await rig.registry.registerDevice({
        driverData: bootable.driverData,
        driverDeviceId: bootable.deviceId,
        provisionDuration: 0,
        spec: { model: "Phone", osVersion: "1", physical: false, platform: "ios" },
      });
      await rig.registry.transitionDevice(
        idle.id,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId: idle.id }),
      );

      const shutdownCalls = () =>
        rig.driver.calls
          .filter((call) => call.operation === "shutdown")
          .map((call) => (call.arguments[0] as { deviceId: string }).deviceId);
      const failureLines = () =>
        sink.records.filter(
          (record) =>
            record.level === "warn" && record.message === "warm pool shutdown of a device failed",
        );
      const stateOf = (deviceId: string) =>
        rig.registry.snapshot.devices.find((device) => device.id === deviceId)?.state;
      return { ...rig, failureLines, ghost, healthy: idle, shutdownCalls, stateOf };
    }

    it("leaves a device of a platform with no driver out of the shutdown choice, shutting down the next least recently used device and coming back under budget", async () => {
      const rig = await overBudgetWithARefusedPlatformsDeviceFirst();

      await rig.core.passWarmPool();
      await rig.core.settle();
      rig.clock.advance(PAST_A_TICK);
      await rig.core.passWarmPool();
      await rig.core.settle();
      rig.clock.advance(PAST_A_TICK);
      await rig.core.passWarmPool();
      await rig.core.settle();

      expect(rig.shutdownCalls()).toEqual([rig.healthy.driverDeviceId]);
      expect(rig.stateOf(rig.healthy.id)).toBe("shutdown");
      expect(rig.stateOf(rig.ghost.id)).toBe("ready");
      expect(rig.failureLines()).toEqual([]);
      expect(rig.core.capacityReader.runningCapacity.global.overLimit).toBe(false);
    });
  });
});

describe("createCore on a host with no iOS driver (#1689)", () => {
  it("reports no iOS device or running slot, no iOS warm reserve, and a global running limit of the Android slots alone", async () => {
    // why: the default resource limits on 8 CPUs and 32 GiB are 4 iOS and 2 Android, 6 in all.
    const { core, registry } = await build({
      androidOnly: true,
      overrides: { warmPool: { reserveRunning: { android: 1, ios: 1 } } },
    });

    const figures = buildCapacityFigures(registry.snapshot.virtualDevices, core.capacityReader);

    expect({
      ios: { limit: figures.ios.limit, maxRunning: figures.ios.maxRunning },
      android: { limit: figures.android.limit, maxRunning: figures.android.maxRunning },
      global: { maxRunning: figures.global.maxRunning, overLimit: figures.global.overLimit },
      reserveRunning: core.warmPoolReader.figures().reserveRunning,
    }).toStrictEqual({
      ios: { limit: 0, maxRunning: 0 },
      android: { limit: 2, maxRunning: 2 },
      global: { maxRunning: 2, overLimit: false },
      reserveRunning: { android: 1, ios: 0 },
    });
  });
});

describe("createCore with a backend's own RAM figure", () => {
  it("counts a device of that backend at the figure in the RAM budget", async () => {
    const GIBIBYTE = 1024 ** 3;
    const { core, registry } = await build({
      androidOnly: true,
      backendBytesPerDevice: { redroid: 3 * GIBIBYTE },
    });
    const register = (backend: string) =>
      registry.registerDevice({
        driverData: { fakeDeviceId: `fk-${backend}` },
        driverDeviceId: `drv-${backend}`,
        provisionDuration: 0,
        spec: { backend, model: "Pixel 8", osVersion: "34", physical: false, platform: "android" },
      });

    await register("redroid");

    expect(core.capacityReader.ramBudget?.usedBytes).toBe(3 * GIBIBYTE);
  });
});
