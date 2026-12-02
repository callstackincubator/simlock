import { describe, expect, it, vi } from "vitest";
import {
  type DeviceRequest,
  type LeaseGrant,
  type LeaseProgress,
  NoDriverError,
  type MaxPerRequester,
  type PhysicalDevice,
  UnknownModelError,
} from "../core/index.js";
import {
  FakeDriver,
  loadTestRegistry,
  testComponentWiring,
  testStateOf,
} from "../core/testing.js";
import { EventBus, type EventMap } from "../bus/index.js";
import { FakeClock, FakeSystemStats } from "../ports/index.js";
import {
  NoCapacityError,
  PhysicalCapabilityMissingError,
} from "./lease-acquisition-coordinator.js";
import { createTestEngine, type TestEngineConfig } from "./testing.js";
import { QueueTimeoutError, RequestCancelledError } from "./wait-queue.js";

const gibibyte = 1024 ** 3;

const physicalRequest = {
  model: "iPhone 15 Pro",
  physical: true,
  platform: "ios",
} as const satisfies DeviceRequest;

const virtualRequest = {
  model: "iPhone 16",
  osVersion: "26.5",
  platform: "ios",
} as const satisfies DeviceRequest;

function config(leaseOverrides: object = {}): TestEngineConfig {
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
    idle: { deleteAfterMs: 60_000, shutdownAfterMs: 10_000 },
    lease: {
      defaultTtlMs: 3_600_000,
      maxTtlMs: 14_400_000,
      identity: { ios: "reusable", android: "reusable" },
      requestRetentionMs: 600_000,
      endedIdRetentionMs: 600_000,
      maxRequestRecords: 10_000,
      maxPerRequester: 1,
      endWaitMs: 600_000,
      ...leaseOverrides,
    },
    capacity: {
      strategy: "resource",
      config: {
        limits: {
          android: { maxDevices: 1, maxRunning: 1 },
          ios: { maxDevices: 1, maxRunning: 1 },
          maxRunning: 2,
        },
        ramBudget: {
          androidBytesPerDevice: 4 * gibibyte,
          iosBytesPerDevice: gibibyte,
        },
      },
    },
    warmPool: {
      enabled: false,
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

async function createHarness(
  options: {
    readonly reclaimEstimateMs?: number;
    readonly lease?: { readonly maxPerRequester?: MaxPerRequester };
  } = {},
) {
  const clock = new FakeClock(1_000);
  const bus = new EventBus(clock);
  const driver = new FakeDriver({
    availableOsVersions: ["26.5"],
    clock,
    ...(options.reclaimEstimateMs === undefined
      ? {}
      : { estimateMs: { reclaim: options.reclaimEstimateMs } }),
    platform: "ios",
  });
  let nextId = 1;
  const registry = await loadTestRegistry({
    clock,
    eventBus: bus,
    idGenerator: { generate: () => `${nextId++}` },
  });
  const wiring = testComponentWiring({
    clock,
    drivers: [driver],
    eventBus: bus,
    registry,
  });
  const engine = createTestEngine({
    ...wiring,
    clock,
    config: config(options.lease),
    drivers: [driver],
    eventBus: bus,
    idGenerator: { generate: () => `request-${nextId++}` },
    registry,
    state: testStateOf(registry),
    systemStats: new FakeSystemStats({
      cpuCount: 8,
      totalRamBytes: 32 * gibibyte,
    }),
  });
  return { bus, clock, decisions: wiring.decisions, driver, engine, registry };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function enrollIphone(
  harness: Harness,
  driverDeviceId: string,
  hardwareSerial?: string,
): Promise<PhysicalDevice> {
  const device = await harness.registry.enrollPhysical({
    apps: [],
    class: "phone",
    driverDeviceId,
    ...(hardwareSerial === undefined ? {} : { hardwareSerial }),
    model: "iPhone 15 Pro",
    osVersion: "18.4",
    platform: "ios",
  });
  harness.driver.setPhysicalPresence(driverDeviceId, true);
  return device;
}

async function enrollModel(
  harness: Harness,
  driverDeviceId: string,
  model: string,
  tags?: readonly string[],
): Promise<PhysicalDevice> {
  const device = await harness.registry.enrollPhysical({
    apps: [],
    class: "phone",
    driverDeviceId,
    model,
    osVersion: "18.4",
    platform: "ios",
    ...(tags === undefined ? {} : { tags }),
  });
  harness.driver.setPhysicalPresence(driverDeviceId, true);
  return device;
}

async function startReclaiming(
  harness: Harness,
  device: PhysicalDevice,
): Promise<void> {
  await harness.registry.transitionDevice(device.id, "leased");
  await harness.registry.transitionDevice(device.id, "reclaiming");
}

async function finishReclaim(
  harness: Harness,
  device: PhysicalDevice,
): Promise<void> {
  await harness.registry.transitionDevice(device.id, "ready", {
    event: "device.reclaimed",
    payload: { deviceId: device.id, duration: 0, strategy: "uninstall" },
  });
}

function asking(requesterId: string, extra: object = {}) {
  return { ownerId: requesterId, requesterId, ...extra };
}

async function flush(): Promise<void> {
  for (let count = 0; count < 500; count += 1) {
    await Promise.resolve();
  }
}

async function outcome(
  promise: Promise<LeaseGrant>,
): Promise<LeaseGrant | Error | "pending"> {
  return Promise.race([
    promise.catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
    ),
    flush().then(() => "pending" as const),
  ]);
}

function eventsNamed<Name extends keyof EventMap>(
  harness: Harness,
  name: Name,
) {
  return harness.bus.replay().filter((event) => event.event === name);
}

function stateOf(harness: Harness, device: PhysicalDevice): string | undefined {
  return harness.registry.snapshot.devices.find(
    (candidate) => candidate.id === device.id,
  )?.state;
}

function presenceEntries(harness: Harness): unknown[] {
  return harness.driver.calls
    .filter((call) => call.operation === "listPresentPhysical")
    .map((call) => call.arguments[0]);
}

function presenceReads(harness: Harness): unknown[] {
  return presenceEntries(harness).map((entries) =>
    (entries as readonly { readonly driverDeviceId: string }[]).map(
      (entry) => entry.driverDeviceId,
    ),
  );
}

async function waiterMidPresenceRead(
  options: { readonly timeoutMs?: number; readonly runId?: string } = {},
) {
  const harness = await createHarness();
  const device = await enrollIphone(harness, "UDID-A");
  await startReclaiming(harness, device);
  harness.driver.holdPresenceReads("UDID-A");
  const promise = harness.engine.request(
    physicalRequest,
    asking("agent", options),
  );
  await flush();
  await finishReclaim(harness, device);
  harness.engine.leasing.corePorts.notifyAvailability();
  await flush();
  return { device, harness, promise };
}

async function queuedLines() {
  const harness = await createHarness();
  await enrollIphone(harness, "UDID-A");
  await harness.engine.request(physicalRequest, asking("physical-holder"));
  await harness.engine.request(virtualRequest, asking("virtual-holder"));
  const marker = harness.bus.replay().length;
  void harness.engine.request(physicalRequest, asking("physical-1"));
  void harness.engine.request(physicalRequest, asking("physical-2"));
  void harness.engine.request(virtualRequest, asking("virtual-1"));
  await flush();
  return { harness, marker };
}

describe("createLeasing with physical devices", () => {
  it("ends a physical request for a platform with no driver NO_DRIVER, lease.rejected unresolvable-spec", async () => {
    const harness = await createHarness();

    const result = await outcome(
      harness.engine.request(
        { ...physicalRequest, platform: "android" },
        asking("agent"),
      ),
    );

    expect(result).toBeInstanceOf(NoDriverError);
    expect(eventsNamed(harness, "lease.rejected")).toMatchObject([
      {
        payload: {
          reason: "unresolvable-spec",
          requestSpec: { physical: true },
        },
      },
    ]);
  });

  it("makes no listCatalog and no resolveSpec call on the fake driver for a physical request, granted or refused", async () => {
    const lookups = (harness: Harness) =>
      harness.driver.calls
        .map((call) => call.operation)
        .filter(
          (operation) =>
            operation === "listCatalog" || operation === "resolveSpec",
        );
    const granting = await createHarness();
    const device = await enrollIphone(granting, "UDID-A");
    const refusing = await createHarness();

    const granted = await outcome(
      granting.engine.request(physicalRequest, asking("agent")),
    );
    const refused = await outcome(
      refusing.engine.request(
        { class: "tablet", physical: true, platform: "ios" },
        asking("agent"),
      ),
    );

    expect(lookups(granting)).toEqual([]);
    expect(lookups(refusing)).toEqual([]);
    expect(granted).toMatchObject({ device: { id: device.id } });
    expect(refused).toBeInstanceOf(UnknownModelError);
  });

  it("reads a device's presence before the grant with its driverDeviceId and hardwareSerial", async () => {
    const harness = await createHarness();
    await enrollIphone(harness, "UDID-A", "SER-A");

    const result = await outcome(
      harness.engine.request(physicalRequest, asking("agent")),
    );

    expect(result).toMatchObject({ device: { driverDeviceId: "UDID-A" } });
    expect(presenceEntries(harness)).toEqual([
      [{ driverDeviceId: "UDID-A", hardwareSerial: "SER-A" }],
    ]);
  });

  it("counts a presence read that rejects as not present and releases the grant claim", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");
    harness.driver.failOn(
      "listPresentPhysical",
      1,
      new Error("adb: device offline"),
    );

    const result = await outcome(
      harness.engine.request(
        physicalRequest,
        asking("agent", { noWait: true }),
      ),
    );

    expect(result).toBeInstanceOf(NoCapacityError);
    expect(presenceReads(harness)).toEqual([["UDID-A"]]);
    expect(stateOf(harness, device)).toBe("ready");
    const next = await outcome(
      harness.engine.request(physicalRequest, asking("next", { noWait: true })),
    );
    expect(next).toMatchObject({ device: { id: device.id } });
  });

  it("does not grant a device whose state changed during its presence read, and plans the waiter again", async () => {
    const harness = await createHarness();
    const first = await enrollIphone(harness, "UDID-A");
    const second = await enrollIphone(harness, "UDID-B");
    harness.driver.holdPresenceReads("UDID-A");

    const promise = harness.engine.request(physicalRequest, asking("agent"));
    await flush();
    expect(harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    await harness.registry.transitionDevice(first.id, "leased");
    harness.driver.releasePresenceReads();
    const result = await outcome(promise);

    expect(result).toMatchObject({ device: { id: second.id } });
    expect(presenceReads(harness)).toEqual([["UDID-A"], ["UDID-B"]]);
    expect(stateOf(harness, first)).toBe("leased");
    await harness.registry.transitionDevice(first.id, "reclaiming");
    await finishReclaim(harness, first);
    const next = await outcome(
      harness.engine.request(physicalRequest, asking("next", { noWait: true })),
    );
    expect(next).toMatchObject({ device: { id: first.id } });
  });

  it("grants a physical request with device tags only a fitting phone that holds every one, else CAPABILITY_MISSING, and UNKNOWN_MODEL when no phone fits the model", async () => {
    const cases: {
      readonly model: string;
      readonly names: string[];
      readonly expected: "tagged" | "missing" | "unknown";
    }[] = [
      { expected: "tagged", model: "iPhone 15 Pro", names: ["public-net"] },
      { expected: "missing", model: "iPhone 14", names: ["public-net"] },
      { expected: "missing", model: "iPhone 15 Pro", names: ["bank-network"] },
      {
        expected: "missing",
        model: "iPhone 15 Pro",
        names: ["public-net", "eu-west"],
      },
      { expected: "unknown", model: "iPhone 9", names: ["public-net"] },
    ];

    for (const { expected, model, names } of cases) {
      const harness = await createHarness();
      await enrollModel(harness, "UDID-PLAIN", "iPhone 14");
      await enrollModel(harness, "UDID-OTHER", "iPhone 15 Pro");
      const tagged = await enrollModel(
        harness,
        "UDID-TAGGED",
        "iPhone 15 Pro",
        ["public-net"],
      );

      const result = await outcome(
        harness.engine.request(
          { model, physical: true, platform: "ios" },
          asking("agent", { deviceTags: names }),
        ),
      );

      if (expected === "tagged")
        expect(result).toMatchObject({ device: { id: tagged.id } });
      else if (expected === "unknown")
        expect(result).toBeInstanceOf(UnknownModelError);
      else {
        expect(result).toBeInstanceOf(PhysicalCapabilityMissingError);
        expect(result).toMatchObject({ capabilities: names });
      }
    }
  });

  it("does not grant a phone whose tags were cleared during its presence read, and plans the waiter again for another phone that holds them", async () => {
    const harness = await createHarness();
    const first = await enrollModel(harness, "UDID-A", "iPhone 15 Pro", [
      "public-net",
    ]);
    const second = await enrollModel(harness, "UDID-B", "iPhone 15 Pro", [
      "public-net",
    ]);
    harness.driver.holdPresenceReads("UDID-A");

    const promise = harness.engine.request(
      physicalRequest,
      asking("agent", { deviceTags: ["public-net"] }),
    );
    await flush();
    expect(harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    await harness.registry.setPhysicalTags(first.id, []);
    harness.driver.releasePresenceReads();
    const result = await outcome(promise);

    expect(result).toMatchObject({ device: { id: second.id } });
    expect(stateOf(harness, first)).toBe("ready");
    const plain = await outcome(
      harness.engine.request(
        physicalRequest,
        asking("plain", { noWait: true }),
      ),
    );
    expect(plain).toMatchObject({ device: { id: first.id } });
  });

  it("grants a tagged waiter the only phone whose tags were cleared at the grant check and restored after it, without another event", async () => {
    const harness = await createHarness();
    const phone = await enrollModel(harness, "UDID-A", "iPhone 15 Pro", [
      "public-net",
    ]);
    harness.driver.holdPresenceReads("UDID-A");

    const promise = harness.engine.request(
      physicalRequest,
      asking("agent", { deviceTags: ["public-net"] }),
    );
    await flush();
    await harness.registry.setPhysicalTags(phone.id, []);
    harness.driver.releasePresenceReads();
    while (harness.engine.core.claims.isClaimed(phone.id))
      await Promise.resolve();
    await harness.registry.setPhysicalTags(phone.id, ["public-net"]);

    expect(await outcome(promise)).toMatchObject({ device: { id: phone.id } });
  });

  it("grants an untagged waiter queued behind a tagged one the phone whose tags were cleared during the presence read, without another event", async () => {
    const harness = await createHarness();
    const phone = await enrollModel(harness, "UDID-A", "iPhone 15 Pro", [
      "public-net",
    ]);
    harness.driver.holdPresenceReads("UDID-A");

    const tagged = harness.engine.request(
      physicalRequest,
      asking("tagged", { deviceTags: ["public-net"] }),
    );
    await flush();
    const plain = harness.engine.request(physicalRequest, asking("plain"));
    await flush();
    await harness.registry.setPhysicalTags(phone.id, []);
    harness.driver.releasePresenceReads();

    expect(await outcome(tagged)).toBeInstanceOf(
      PhysicalCapabilityMissingError,
    );
    expect(await outcome(plain)).toMatchObject({ device: { id: phone.id } });
  });

  it("waits for a busy tagged phone and never takes an untagged one, and an older waiter that needs a tag does not hold an untagged phone", async () => {
    const harness = await createHarness();
    const tagged = await enrollModel(harness, "UDID-TAGGED", "iPhone 15 Pro", [
      "public-net",
    ]);
    const plain = await enrollModel(harness, "UDID-PLAIN", "iPhone 15 Pro");
    await harness.registry.transitionDevice(tagged.id, "leased");

    const older = harness.engine.request(
      physicalRequest,
      asking("older", { deviceTags: ["public-net"] }),
    );
    const newer = await outcome(
      harness.engine.request(
        physicalRequest,
        asking("newer", { noWait: true }),
      ),
    );

    expect(await outcome(older)).toBe("pending");
    expect(newer).toMatchObject({ device: { id: plain.id } });
    expect(stateOf(harness, tagged)).toBe("leased");

    await harness.registry.transitionDevice(tagged.id, "reclaiming");
    await finishReclaim(harness, tagged);
    harness.engine.leasing.corePorts.notifyAvailability();
    expect(await outcome(older)).toMatchObject({ device: { id: tagged.id } });
  });

  it("does not let a new physical request take a ready device that an older queued physical request matches", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");
    harness.driver.setPhysicalPresence("UDID-A", false);
    const older = harness.engine.request(physicalRequest, asking("older"));
    expect(await outcome(older)).toBe("pending");
    harness.driver.setPhysicalPresence("UDID-A", true);

    const newer = await outcome(
      harness.engine.request(
        physicalRequest,
        asking("newer", { noWait: true }),
      ),
    );

    expect(newer).toBeInstanceOf(NoCapacityError);
    expect(stateOf(harness, device)).toBe("ready");
    expect(harness.driver.calls.map((call) => call.operation)).not.toContain(
      "provision",
    );
    harness.engine.leasing.corePorts.notifyAvailability();
    expect(await outcome(older)).toMatchObject({ device: { id: device.id } });
  });

  it("grants a new physical request a ready device that an older physical request also matches while the older one is mid presence read for another device", async () => {
    const harness = await createHarness();
    const first = await enrollIphone(harness, "UDID-A");
    const second = await enrollIphone(harness, "UDID-B");
    harness.driver.holdPresenceReads("UDID-A");
    const older = harness.engine.request(physicalRequest, asking("older"));
    await flush();
    expect(harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);

    const newer = await outcome(
      harness.engine.request(physicalRequest, asking("newer")),
    );
    harness.driver.releasePresenceReads();

    expect(newer).toMatchObject({ device: { id: second.id } });
    expect(await outcome(older)).toMatchObject({ device: { id: first.id } });
  });

  it("gives no reclaiming progress stage to a physical waiter whose only match is reclaiming", async () => {
    const harness = await createHarness({ reclaimEstimateMs: 34_000 });
    const device = await enrollIphone(harness, "UDID-A");
    await startReclaiming(harness, device);
    const progress: LeaseProgress[] = [];

    const result = await outcome(
      harness.engine.request(
        physicalRequest,
        asking("agent", {
          onProgress: (update: LeaseProgress) => progress.push(update),
        }),
      ),
    );

    expect(result).toBe("pending");
    expect(progress).toEqual([{ queuePosition: 1, stage: "queued" }]);
    expect(stateOf(harness, device)).toBe("reclaiming");
  });

  it("grants both of two queued physical requests that match two devices that become ready at once: two devices, two waiters, one wake", async () => {
    const harness = await createHarness();
    const first = await enrollIphone(harness, "UDID-A");
    const second = await enrollIphone(harness, "UDID-B");
    await startReclaiming(harness, first);
    await startReclaiming(harness, second);
    const older = harness.engine.request(physicalRequest, asking("older"));
    const newer = harness.engine.request(physicalRequest, asking("newer"));
    await flush();
    await finishReclaim(harness, first);
    await finishReclaim(harness, second);

    harness.engine.leasing.corePorts.notifyAvailability();
    const results = [await outcome(older), await outcome(newer)];

    expect(results).toMatchObject([
      { device: { id: first.id } },
      { device: { id: second.id } },
    ]);
  });

  it("does not grant a waiter that times out, is cancelled, or is killed by nuke during its presence read: the device stays ready and the grant claim is released", async () => {
    const grantsNext = async ({
      device,
      harness,
    }: Awaited<ReturnType<typeof waiterMidPresenceRead>>) => {
      expect(stateOf(harness, device)).toBe("ready");
      const next = await outcome(
        harness.engine.request(
          physicalRequest,
          asking("next", { noWait: true }),
        ),
      );
      expect(next).toMatchObject({ device: { id: device.id } });
    };

    const timedOut = await waiterMidPresenceRead({ timeoutMs: 1_000 });
    expect(timedOut.harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    timedOut.harness.clock.advance(1_000);
    timedOut.harness.driver.releasePresenceReads();
    expect(await outcome(timedOut.promise)).toBeInstanceOf(QueueTimeoutError);
    await grantsNext(timedOut);

    const cancelled = await waiterMidPresenceRead();
    expect(cancelled.harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    expect(await cancelled.harness.engine.cancelPending("agent")).toBe(
      "cancelled",
    );
    cancelled.harness.driver.releasePresenceReads();
    expect(await outcome(cancelled.promise)).toBeInstanceOf(
      RequestCancelledError,
    );
    await grantsNext(cancelled);

    const killed = await waiterMidPresenceRead();
    expect(killed.harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    const nuking = killed.harness.engine.nuke(false);
    expect(await outcome(killed.promise)).toMatchObject({
      name: "NukeCancelledError",
    });
    killed.harness.driver.releasePresenceReads();
    await nuking;
    expect(killed.harness.registry.snapshot.leases).toEqual([]);
    await grantsNext(killed);
  });

  it("cancels a physical request of the run during its presence read: it is not granted, its id is listed, the device stays ready", async () => {
    const { device, harness, promise } = await waiterMidPresenceRead({
      runId: "nightly-7",
    });
    expect(harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    const requestId = harness.engine.waitingRequests()[0]?.id;

    const released = await harness.engine.releaseRun("nightly-7", "agent");
    harness.driver.releasePresenceReads();

    expect(released).toEqual({ leaseIds: [], requestIds: [requestId] });
    expect(await outcome(promise)).toBeInstanceOf(RequestCancelledError);
    expect(stateOf(harness, device)).toBe("ready");
    const next = await outcome(
      harness.engine.request(physicalRequest, asking("next", { noWait: true })),
    );
    expect(next).toMatchObject({ device: { id: device.id } });
  });

  it("wakes the queue after a grant: a queued physical request that no wake reached since a second device became ready is granted it", async () => {
    const harness = await createHarness();
    const first = await enrollIphone(harness, "UDID-A");
    const second = await enrollIphone(harness, "UDID-B");
    await startReclaiming(harness, first);
    await startReclaiming(harness, second);
    harness.driver.holdPresenceReads("UDID-A");
    const older = harness.engine.request(physicalRequest, asking("older"));
    const newer = harness.engine.request(physicalRequest, asking("newer"));
    await flush();
    await finishReclaim(harness, first);
    harness.engine.leasing.corePorts.notifyAvailability();
    await flush();
    await finishReclaim(harness, second);

    harness.driver.releasePresenceReads();

    expect(await outcome(older)).toMatchObject({ device: { id: first.id } });
    expect(await outcome(newer)).toMatchObject({ device: { id: second.id } });
  });

  it("drives every queued physical waiter on one wake, so a newer waiter is granted its ready device while an older one still waits for another model", async () => {
    const harness = await createHarness();
    const wanted = await enrollIphone(harness, "UDID-A");
    const other = await harness.registry.enrollPhysical({
      apps: [],
      class: "phone",
      driverDeviceId: "UDID-B",
      model: "iPhone 13",
      osVersion: "18.4",
      platform: "ios",
    });
    harness.driver.setPhysicalPresence("UDID-B", true);
    await harness.registry.transitionDevice(other.id, "leased");
    await startReclaiming(harness, wanted);
    const older = harness.engine.request(
      { ...physicalRequest, model: "iPhone 13" },
      asking("older"),
    );
    const newer = harness.engine.request(physicalRequest, asking("newer"));
    await flush();
    await finishReclaim(harness, wanted);

    harness.engine.leasing.corePorts.notifyAvailability();

    expect(await outcome(newer)).toMatchObject({ device: { id: wanted.id } });
    expect(await outcome(older)).toBe("pending");
  });

  it("grants the next queued physical request the device that a cancelled waiter held a grant claim on during its presence read", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");
    harness.driver.holdPresenceReads("UDID-A");
    const cancelled = harness.engine.request(
      physicalRequest,
      asking("cancelled"),
    );
    await flush();
    expect(harness.engine.waitingRequests()).toMatchObject([
      { stage: "starting" },
    ]);
    const next = harness.engine.request(physicalRequest, asking("next"));
    await flush();

    expect(await harness.engine.cancelPending("cancelled")).toBe("cancelled");
    harness.driver.releasePresenceReads();

    expect(await outcome(cancelled)).toBeInstanceOf(RequestCancelledError);
    expect(await outcome(next)).toMatchObject({ device: { id: device.id } });
  });

  it("cancelling a queued physical request makes the one held for it plan again and list its own reason", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");
    const blocker = harness.engine.core.claims.tryClaim(
      device.id,
      "boot",
      "blocker",
    );
    expect(blocker).toBeDefined();
    const older = harness.engine.request(physicalRequest, asking("older"));
    void harness.engine.request(physicalRequest, asking("newer"));
    await flush();
    expect(harness.engine.waitingRequests()).toMatchObject([
      { reason: "no-free-physical", requesterId: "older", stage: "queued" },
      {
        reason: "behind-earlier-request",
        requesterId: "newer",
        stage: "queued",
      },
    ]);

    expect(await harness.engine.cancelPending("older")).toBe("cancelled");
    await flush();

    expect(await outcome(older)).toBeInstanceOf(RequestCancelledError);
    expect(harness.engine.waitingRequests()).toMatchObject([
      { reason: "no-free-physical", requesterId: "newer", stage: "queued" },
    ]);
  });

  it("lists no reason for a physical request held in its presence read", async () => {
    const { harness } = await waiterMidPresenceRead();

    expect(harness.engine.waitingRequests()).toMatchObject([
      { requesterId: "agent", stage: "starting" },
    ]);
    expect(harness.engine.waitingRequests()[0]).not.toHaveProperty("reason");
  });

  it("releases the grant claim, leaves the device ready, keeps the waiter queued and says no-free-physical when the lease write of a physical grant throws", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");
    const createLease = vi
      .spyOn(harness.registry, "createLease")
      .mockRejectedValueOnce(new Error("disk full"));

    const pending = harness.engine.request(physicalRequest, asking("agent"));
    const result = await outcome(pending);
    await flush();

    expect(createLease).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: device.id }),
    );
    expect(result).toBe("pending");
    expect(harness.engine.physicalQueueDepth).toBe(1);
    expect(stateOf(harness, device)).toBe("ready");
    expect(harness.registry.snapshot.leases).toEqual([]);
    expect(harness.engine.waitingRequests()).toMatchObject([
      { reason: "no-free-physical", requesterId: "agent", stage: "queued" },
    ]);
    harness.engine.leasing.corePorts.notifyAvailability();
    expect(await outcome(pending)).toMatchObject({ device: { id: device.id } });
  });

  it("a physical lease counts toward lease.maxPerRequester like a virtual one", async () => {
    const harness = await createHarness({ lease: { maxPerRequester: 2 } });
    await enrollIphone(harness, "UDID-A");

    await expect(
      harness.engine.request(physicalRequest, asking("agent-1")),
    ).resolves.toMatchObject({ lease: { id: expect.any(String) } });
    await expect(
      harness.engine.request(virtualRequest, asking("agent-1")),
    ).resolves.toMatchObject({
      lease: { id: expect.any(String) },
    });
    const third = await outcome(
      harness.engine.request(virtualRequest, asking("agent-1")),
    );

    expect(third).toMatchObject({ name: "RequesterAlreadyLeasedError" });
  });

  it("a physical iPhone lease counts against the iOS limit of a per-platform lease.maxPerRequester", async () => {
    const harness = await createHarness({
      lease: { maxPerRequester: { ios: 1, android: 1 } },
    });
    await enrollIphone(harness, "UDID-A");
    const phone = await harness.engine.request(
      physicalRequest,
      asking("agent-1"),
    );

    const simulator = await outcome(
      harness.engine.request(virtualRequest, asking("agent-1")),
    );

    expect(simulator).toMatchObject({
      message: `Requester agent-1 already holds iOS lease ${phone.lease.id}; release it (\`simlock release ${phone.lease.id}\`) before requesting another iOS device`,
      name: "RequesterAlreadyLeasedError",
    });
  });

  it("declines a probe for a physical request nothing could match unresolvable-spec, and one whose matches are all leased no-wait", async () => {
    const none = await createHarness();
    const unmatched = await outcome(
      none.engine.request(
        physicalRequest,
        asking("gateway", { fleetRequestId: "fleet_1", noWait: true }),
      ),
    );
    const busy = await createHarness();
    await enrollIphone(busy, "UDID-A");
    await busy.engine.request(physicalRequest, asking("holder"));
    const leased = await outcome(
      busy.engine.request(
        physicalRequest,
        asking("gateway", { fleetRequestId: "fleet_2", noWait: true }),
      ),
    );

    expect(unmatched).toBeInstanceOf(UnknownModelError);
    expect(eventsNamed(none, "lease.requested")).toMatchObject([
      { payload: { requestSpec: { physical: true } } },
    ]);
    expect(eventsNamed(none, "lease.declined")).toMatchObject([
      {
        payload: {
          fleetRequestId: "fleet_1",
          reason: "unresolvable-spec",
          requestSpec: { physical: true },
        },
      },
    ]);
    expect(leased).toBeInstanceOf(NoCapacityError);
    expect(eventsNamed(busy, "lease.declined")).toMatchObject([
      {
        payload: {
          fleetRequestId: "fleet_2",
          reason: "no-wait",
          requestSpec: { physical: true },
        },
      },
    ]);
  });
});

describe("createLeasing with a physical and a virtual line", () => {
  it("emits queue.changed with physical true for a physical waiter and with the depth alone for a virtual one", async () => {
    const { harness, marker } = await queuedLines();

    const changes = harness.bus
      .replay()
      .slice(marker)
      .filter((event) => event.event === "queue.changed")
      .map((event) => event.payload);

    expect(changes).toEqual([
      { depth: 1, physical: true },
      { depth: 2, physical: true },
      { depth: 1 },
    ]);
  });

  it("numbers lease.queued within the line the request waits in", async () => {
    const { harness, marker } = await queuedLines();

    const positions = harness.bus
      .replay()
      .slice(marker)
      .filter((event) => event.event === "lease.queued")
      .map((event) => event.payload.queuePosition);

    expect(positions).toEqual([1, 2, 1]);
  });

  it("reports the depth of each line apart through queueDepth and physicalQueueDepth", async () => {
    const { harness } = await queuedLines();

    expect([
      harness.engine.queueDepth,
      harness.engine.physicalQueueDepth,
      harness.engine.leasing.queueDepth,
      harness.engine.leasing.physicalQueueDepth,
    ]).toEqual([1, 2, 1, 2]);
  });

  it("lists a waiting physical request with physical true and a waiting virtual one without it, each with why it waits", async () => {
    const { harness } = await queuedLines();

    expect(
      harness.engine.waitingRequests().map((waiting) => waiting.spec),
    ).toEqual([
      { model: "iPhone 15 Pro", physical: true, platform: "ios" },
      { model: "iPhone 15 Pro", physical: true, platform: "ios" },
      { model: "iPhone 16", osVersion: "26.5", platform: "ios" },
    ]);
    expect(harness.engine.waitingRequests()).toMatchObject([
      {
        requesterId: "physical-1",
        reason: "no-free-physical",
        stage: "queued",
      },
      {
        requesterId: "physical-2",
        reason: "no-free-physical",
        stage: "queued",
      },
      { requesterId: "virtual-1", reason: "device-limit", stage: "queued" },
    ]);
  });
});

async function enrollPhone(
  harness: Harness,
  driverDeviceId: string,
  model: string,
  osVersion = "18.4",
  deviceClass: "phone" | "tablet" = "phone",
): Promise<PhysicalDevice> {
  const device = await harness.registry.enrollPhysical({
    apps: [],
    class: deviceClass,
    driverDeviceId,
    model,
    osVersion,
    platform: "ios",
  });
  harness.driver.setPhysicalPresence(driverDeviceId, true);
  return device;
}

describe("createLeasing: which physical device a request is granted", () => {
  it("records a physical grant as lease.granted from a warm device", async () => {
    const harness = await createHarness();
    const device = await enrollIphone(harness, "UDID-A");

    await harness.engine.request(physicalRequest, asking("agent"));

    expect(eventsNamed(harness, "lease.granted")).toMatchObject([
      { payload: { deviceId: device.id, requester: "agent", source: "warm" } },
    ]);
  });

  it("grants the enrolled device whose model the request names, not the first enrolled one", async () => {
    const harness = await createHarness();
    await enrollPhone(harness, "UDID-A", "iPhone 15 Pro");
    const second = await enrollPhone(harness, "UDID-B", "iPhone 14");

    const result = await outcome(
      harness.engine.request(
        { model: "iPhone 14", physical: true, platform: "ios" },
        asking("a"),
      ),
    );

    expect(result).toMatchObject({ device: { id: second.id } });
  });

  it.each([
    {
      field: "os version",
      accepted: { osVersion: "18.4" },
      refused: { osVersion: "17.0" },
    },
    {
      field: "class",
      accepted: { class: "phone" },
      refused: { class: "tablet" },
    },
  ] as const)(
    "refuses a physical request whose $field no enrolled device has, and grants it with the $field one has",
    async ({ accepted, refused }) => {
      const granting = await createHarness();
      const device = await enrollPhone(
        granting,
        "UDID-A",
        "iPhone 15 Pro",
        "18.4",
      );
      const refusing = await createHarness();
      await enrollPhone(refusing, "UDID-A", "iPhone 15 Pro", "18.4");

      const granted = await outcome(
        granting.engine.request(
          { physical: true, platform: "ios", ...accepted },
          asking("a"),
        ),
      );
      const result = await outcome(
        refusing.engine.request(
          { physical: true, platform: "ios", ...refused },
          asking("a"),
        ),
      );

      expect(granted).toMatchObject({ device: { id: device.id } });
      expect(result).toBeInstanceOf(UnknownModelError);
      expect(eventsNamed(refusing, "lease.rejected")).toMatchObject([
        { payload: { reason: "unresolvable-spec" } },
      ]);
    },
  );

  it("names the class on the error of a class request and the model on the error of a model request", async () => {
    const harness = await createHarness();
    await enrollPhone(harness, "UDID-A", "iPhone 15 Pro");

    const byClass = await outcome(
      harness.engine.request(
        { class: "tablet", physical: true, platform: "ios" },
        asking("a"),
      ),
    );
    const byModel = await outcome(
      harness.engine.request(
        { class: "tablet", model: "iPad Pro", physical: true, platform: "ios" },
        asking("b"),
      ),
    );

    expect(byClass).toMatchObject({ class: "tablet", model: undefined });
    expect(byModel).toMatchObject({ class: undefined, model: "iPad Pro" });
  });

  it("refuses a physical request that only an unenrolled physical device matches, and grants it while the device is enrolled", async () => {
    const enrolled = await createHarness();
    const device = await enrollIphone(enrolled, "UDID-A");
    const unenrolled = await createHarness();
    const gone = await enrollIphone(unenrolled, "UDID-A");
    await unenrolled.registry.unenrollPhysical(gone.id);

    const granted = await outcome(
      enrolled.engine.request(physicalRequest, asking("a")),
    );
    const result = await outcome(
      unenrolled.engine.request(physicalRequest, asking("a")),
    );

    expect(granted).toMatchObject({ device: { id: device.id } });
    expect(result).toBeInstanceOf(UnknownModelError);
  });

  it("refuses a physical request that only a virtual device matches", async () => {
    const harness = await createHarness();
    await harness.engine.request(virtualRequest, asking("virtual-holder"));

    const result = await outcome(
      harness.engine.request(
        { ...physicalRequest, model: "iPhone 16" },
        asking("a"),
      ),
    );

    expect(result).toBeInstanceOf(UnknownModelError);
  });

  it("skips a ready physical device that another operation holds and grants the next one", async () => {
    const harness = await createHarness();
    const busy = await enrollPhone(harness, "UDID-A", "iPhone 15 Pro");
    const free = await enrollPhone(harness, "UDID-B", "iPhone 14");
    const hold = harness.engine.core.claims.tryClaim(busy.id, "cleanup");

    const result = await outcome(
      harness.engine.request(
        { class: "phone", physical: true, platform: "ios" },
        asking("agent"),
      ),
    );

    expect(hold).toBeDefined();
    expect(result).toMatchObject({ device: { id: free.id } });
  });

  it("does not hold a ready physical device for an older virtual waiter that asks for the same model", async () => {
    const harness = await createHarness();
    const device = await enrollPhone(harness, "UDID-A", "iPhone 16", "26.5");
    await harness.engine.request(virtualRequest, asking("virtual-holder"));
    void harness.engine.request(virtualRequest, asking("virtual-waiter"));
    await flush();

    const result = await outcome(
      harness.engine.request(
        { model: "iPhone 16", physical: true, platform: "ios" },
        asking("a"),
      ),
    );

    expect(harness.engine.queueDepth).toBe(1);
    expect(result).toMatchObject({ device: { id: device.id } });
  });
});

function holdDecisions(harness: Harness): () => Promise<void> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const running = harness.decisions.run(async () => gate);
  return async () => {
    open();
    await running;
  };
}

describe("createLeasing: waking the queue", () => {
  it("drives only the virtual head, and not a virtual waiter behind it, when the queue is woken", async () => {
    const harness = await createHarness({ reclaimEstimateMs: 34_000 });
    await harness.engine.request(virtualRequest, asking("holder"));
    const holding = harness.registry.snapshot.devices[0];
    if (holding === undefined) throw new Error("no device");
    await harness.registry.transitionDevice(holding.id, "reclaiming");
    const behind: LeaseProgress[] = [];
    const head: LeaseProgress[] = [];
    void harness.engine.request(
      virtualRequest,
      asking("head", {
        onProgress: (update: LeaseProgress) => head.push(update),
      }),
    );
    void harness.engine.request(
      virtualRequest,
      asking("behind", {
        onProgress: (update: LeaseProgress) => behind.push(update),
      }),
    );
    await flush();
    const headBefore = head.length;
    const behindBefore = behind.length;

    harness.engine.leasing.corePorts.notifyAvailability();
    await flush();

    expect(head.length).toBeGreaterThan(headBefore);
    expect(behind).toHaveLength(behindBefore);
  });
});

describe("createLeasing: a physical grant that goes wrong", () => {
  it("times out a waiter whose deadline passes while its next plan waits, and releases the claim that plan took", async () => {
    const harness = await createHarness();
    await enrollPhone(harness, "UDID-A", "iPhone 15 Pro");
    const spare = await enrollPhone(harness, "UDID-B", "iPhone 14");
    harness.driver.setPhysicalPresence("UDID-A", false);
    harness.driver.setPhysicalPresence("UDID-B", false);
    const promise = harness.engine.request(
      { class: "phone", physical: true, platform: "ios" },
      asking("agent", { timeoutMs: 1_000 }),
    );
    await flush();
    harness.driver.setPhysicalPresence("UDID-A", true);
    harness.driver.holdPresenceReads("UDID-A");
    harness.engine.leasing.corePorts.notifyAvailability();
    await flush();
    harness.driver.setPhysicalPresence("UDID-A", false);
    const releaseFirst = holdDecisions(harness);
    harness.driver.releasePresenceReads();
    await flush();
    const releaseSecond = holdDecisions(harness);
    await releaseFirst();
    await flush();
    harness.clock.advance(1_000);

    await releaseSecond();
    const result = await outcome(promise);

    expect(result).toBeInstanceOf(QueueTimeoutError);
    expect(presenceReads(harness)).toEqual([
      ["UDID-A"],
      ["UDID-B"],
      ["UDID-A"],
    ]);
    harness.driver.setPhysicalPresence("UDID-B", true);
    const next = await outcome(
      harness.engine.request(
        { class: "phone", physical: true, platform: "ios" },
        asking("next", { noWait: true }),
      ),
    );
    expect(next).toMatchObject({ device: { id: spare.id } });
  });

  it("does not read the presence of a device again for a queued waiter when an older waiter finds it absent", async () => {
    const harness = await createHarness();
    await enrollIphone(harness, "UDID-A");
    harness.driver.holdPresenceReads("UDID-A");
    const older = harness.engine.request(physicalRequest, asking("older"));
    await flush();
    const newer = harness.engine.request(physicalRequest, asking("newer"));
    await flush();
    harness.driver.setPhysicalPresence("UDID-A", false);

    harness.driver.releasePresenceReads();

    expect(await outcome(older)).toBe("pending");
    expect(await outcome(newer)).toBe("pending");
    expect(presenceReads(harness)).toEqual([["UDID-A"]]);
  });
});
