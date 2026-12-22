import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import type { Config } from "./config/index.js";
import type { DriverRejection } from "../driver-api/index.js";
import type { Registry } from "./registry.js";
import { loadTestRegistry, testConfig, testResourceCapacity } from "./testing.js";
import type { TestEngineConfig } from "../leasing/testing.js";
import { businessEvent } from "../test-support/events.js";

export function loadRegistry(clock: FakeClock, eventBus: EventBus): Promise<Registry> {
  return loadTestRegistry({
    clock,
    eventBus,
    idGenerator: sequence(),
  });
}

export async function readyIosDevice() {
  const clock = new FakeClock(10_000);
  const eventBus = new EventBus(clock);
  const registry = await loadTestRegistry({
    clock,
    eventBus,
    idGenerator: sequence(),
  });
  const registered = await registry.registerDevice({
    driverData: { fakeDeviceId: "device-1" },
    driverDeviceId: "device-1",
    provisionDuration: 0,
    spec: { physical: false, model: "Phone", osVersion: "1", platform: "ios" },
  });
  await registry.transitionDevice(
    registered.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: registered.id }),
  );
  return { eventBus, registry };
}

export function rootRejection(): DriverRejection {
  return {
    event: "driver.root-rejected",
    payload: { platform: "ios", reason: "missing-marker", root: "/Devices" },
    platform: "ios",
    reason: "missing-marker",
    summary: "Refusing the ios device root /Devices: it carries no marker",
  };
}

export async function readyDevice(
  registry: Registry,
  driverDeviceId: string,
  platform: "ios" | "android",
  backend?: string,
) {
  const device = await registry.registerDevice({
    driverData: { fakeDeviceId: driverDeviceId },
    driverDeviceId,
    provisionDuration: 0,
    spec: {
      physical: false,
      model: "Phone",
      osVersion: "1",
      platform,
      ...(backend === undefined ? {} : { backend }),
    },
  });
  await registry.transitionDevice(
    device.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
  );
  return registry.snapshot.devices.find((candidate) => candidate.id === device.id)!;
}

export function sequence() {
  let next = 1;
  return { generate: () => `${next++}` };
}

export function config(
  stalledTransitionOverrides: Partial<Config["stalledTransition"]> = {},
): TestEngineConfig {
  const base = testConfig();
  return {
    ...base,
    diskPressure: { ...base.diskPressure, freeBytesThreshold: 0 },
    idle: { ...base.idle, deleteAfterMs: 10, shutdownAfterMs: 5 },
    lease: {
      ...base.lease,
      defaultTtlMs: 60_000,
      maxTtlMs: 3_600_000,
      endedIdRetentionMs: 600_000,
    },
    capacity: testResourceCapacity({
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 1, maxRunning: 1 },
        maxRunning: 2,
      },
      ramBudget: { androidBytesPerDevice: 1, iosBytesPerDevice: 1 },
    }),
    warmPool: { ...base.warmPool, enabled: true, maxConcurrentBoots: 1, refillDelayMs: 0 },
    stalledTransition: {
      ...base.stalledTransition,
      thresholdMultiplier: 3,
      minimumThresholdMs: 1_000,
      ...stalledTransitionOverrides,
    },
  };
}
