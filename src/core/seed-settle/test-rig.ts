import { expect } from "vitest";

import { businessEvent } from "../../test-support/events.js";
import { FakeSystemStats } from "../../ports/stats/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../ports/logging/index.js";
import { CapacityCoordinator, createCapacityStrategy } from "../capacity/index.js";
import type { MemoryPressureReader } from "../core-ports.js";
import {
  AVD_BACKEND,
  type VirtualSpec,
  type DriverSettleResult,
  type DriverSource,
} from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { SerializedDecision } from "../domain/index.js";
import { flush, createHarness } from "../test-component-installer.js";
import { testConfig } from "../testing.js";
import { createSeedSettler } from "./index.js";
import type { SeedSettler, SettlerDriver } from "./types.js";

export { flush };

type PressureReading = ReturnType<MemoryPressureReader["current"]>;

/** why: a memory pressure port the test drives: `reading` sets the state and calls every listener, as the sampler does after each reading. */
function fakeMemoryPressure(initial: PressureReading) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    reader: {
      current: () => current,
      onReading: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    } satisfies MemoryPressureReader,
    reading(next: PressureReading): void {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}
export const minute = 60_000;
export const THRESHOLD = 10 * 1024 ** 3;

export const quick = (
  id: string,
  leases: number,
  extra: Partial<DriverSource> = {},
): DriverSource => ({
  id,
  kind: "seed",
  leases,
  model: "iPhone 17",
  osVersion: "26.5",
  settled: false,
  ...extra,
});

export const none = { readingAt: 0, step: "none" } as const;
export const warmingPaused = { readingAt: 0, step: "warming-paused" } as const;
export const newDevicesPaused = { readingAt: 0, step: "new-devices-paused" } as const;

interface DriverRig {
  sources: DriverSource[];
  /** why: each call to `settleSeed` with the signal the settler gave it. */
  readonly settles: {
    readonly sourceId: string;
    readonly signal: AbortSignal;
    readonly options: { readonly capAfterReadyMs?: number };
  }[];
  settleSeed?: (sourceId: string, signal: AbortSignal) => Promise<DriverSettleResult>;
  listSources?: () => Promise<readonly DriverSource[]>;
  listCalls: number;
  /** why: each call to `ensureSeed`, the verb an operator's make goes through. */
  readonly ensures: VirtualSpec[];
  ensureSeed?: (spec: VirtualSpec) => Promise<EnsuredSeed>;
  /** why: the image tag the driver gives a seed spec that names none; none by default, as an iOS driver has. */
  defaultImageTag?: string;
  /** why: each question whether a lease of a spec would make a seed, and the answer the test gives (no by default). */
  readonly asked: VirtualSpec[];
  needsSeedMake?: (spec: VirtualSpec) => Promise<boolean>;
}

type EnsuredSeed = Awaited<ReturnType<NonNullable<SettlerDriver["ensureSeed"]>>>;

export interface RigOptions {
  readonly pressure?: MemoryPressureReader["current"] extends () => infer Reading ? Reading : never;
  readonly freeBytes?: number;
  /** why: a platform with a driver that offers no settle verb. */
  readonly androidWithoutVerb?: boolean;
  /** why: an Android driver on the `avd` backend with this API level preinstalled, so a removal of it reaches its in-use check. */
  readonly androidApi?: string;
  /** why: the real Android driver settles early (ADR 0119); a case that needs the quiet rule for Android too turns it off. */
  readonly androidEarly?: boolean;
  /** why: a driver that settles seeds but cannot say whether a lease would make one. */
  readonly androidWithoutNeedsVerb?: boolean;
}

const SIMCTL_BACKEND = "simctl";

/** why: the settler with a real capacity coordinator, installer and decision gate, and a fake driver per platform. */
export async function settlerRig(options: RigOptions = {}) {
  const harness = await createHarness({
    drivers: (clock) => [
      new FakeDriver({
        availableOsVersions: ["26.5"],
        backend: SIMCTL_BACKEND,
        clock,
        defaultBackend: SIMCTL_BACKEND,
        platform: "ios",
      }),
      ...(options.androidApi === undefined
        ? []
        : [
            new FakeDriver({
              availableOsVersions: [options.androidApi],
              backend: AVD_BACKEND,
              clock,
              defaultBackend: AVD_BACKEND,
              platform: "android",
            }),
          ]),
    ],
  });
  const pressure = fakeMemoryPressure(options.pressure ?? none);
  const capacity = new CapacityCoordinator(
    createCapacityStrategy(
      testConfig().capacity,
      new FakeSystemStats({ cpuCount: 8, totalRamBytes: 64 * 1024 ** 3 }),
    ),
    () => undefined,
    pressure.reader,
  );
  const disk = { freeBytes: options.freeBytes ?? THRESHOLD };
  /** why: how often the settler woke the leasing queue. */
  const wakes = { count: 0 };
  const sink = new MemoryLogSink();
  const ios: DriverRig = { asked: [], ensures: [], listCalls: 0, settles: [], sources: [] };
  const android: DriverRig = { asked: [], ensures: [], listCalls: 0, settles: [], sources: [] };
  const drive = (
    platform: "ios" | "android",
    rig: DriverRig,
    verb: boolean,
    early = false,
    needsVerb = true,
  ): SettlerDriver => ({
    platform,
    defaultBackend: platform === "android" ? AVD_BACKEND : SIMCTL_BACKEND,
    ...(early ? { settlesSeedsEarly: true } : {}),
    listSources: async () => {
      rig.listCalls += 1;
      return rig.listSources === undefined ? [...rig.sources] : rig.listSources();
    },
    defaultSeedImageTag: async () => rig.defaultImageTag,
    ...(needsVerb
      ? {
          needsSeedMake: async (spec) => {
            rig.asked.push(spec);
            return rig.needsSeedMake === undefined ? false : rig.needsSeedMake(spec);
          },
        }
      : {}),
    ...(verb
      ? {
          ensureSeed: async (spec) => {
            rig.ensures.push(spec);
            if (rig.ensureSeed !== undefined) return rig.ensureSeed(spec);
            const sourceId = `${spec.model}-seed`;
            return { leases: 0, settled: false, sourceId };
          },
          settleSeed: async (sourceId, settleOptions) => {
            const { signal } = settleOptions;
            rig.settles.push({ options: settleOptions, signal, sourceId });
            if (rig.settleSeed !== undefined) return rig.settleSeed(sourceId, signal);
            // why: a driver that settles replaces the quick seed, so the same seed is never listed again.
            rig.sources = rig.sources.filter((source) => source.id !== sourceId);
            return { reason: "idle", settledAfterMs: 181_000, sourceId: `${sourceId}-settled` };
          },
        }
      : {}),
  });
  const decisions = new SerializedDecision();
  const settler: SeedSettler = createSeedSettler({
    capacity,
    clock: harness.clock,
    components: harness.installer,
    decisions,
    diskPressure: { freeBytesThreshold: THRESHOLD },
    drivers: [
      drive("ios", ios, true),
      drive(
        "android",
        android,
        options.androidWithoutVerb !== true,
        options.androidEarly !== false,
        options.androidWithoutNeedsVerb !== true,
      ),
    ],
    eventBus: harness.bus,
    filesystem: { diskFree: async () => disk.freeBytes },
    logger: new JsonLinesLogger({ clock: harness.clock, sink }),
    memoryPressure: pressure.reader,
    notifyAvailability: () => {
      wakes.count += 1;
    },
    registry: harness.registry,
  });
  /** why: the time a test lets pass; the settler's work is microtasks only, so flushing ends it. */
  const advance = async (ms: number): Promise<void> => {
    harness.clock.advance(ms);
    await flush();
  };
  return {
    advance,
    android,
    capacity,
    clock: harness.clock,
    decisions,
    disk,
    harness,
    ios,
    logs: () => sink.records,
    pressure,
    settler,
    wakes,
    /** why: starts the settler and lets its first check run. */
    async started() {
      settler.start();
      await flush();
    },
  };
}

export type SettlerRig = Awaited<ReturnType<typeof settlerRig>>;

/** why: a virtual device that boots the way a lease's does, so the settler stamps its boot. */
export async function bootDevice(rig: SettlerRig): Promise<string> {
  const { registry } = rig.harness;
  const driverDeviceId = `phone-${String(registry.snapshot.devices.length)}`;
  const device = await registry.registerDevice({
    driverData: { fakeDeviceId: driverDeviceId },
    driverDeviceId,
    provisionDuration: 0,
    spec: { model: "iPhone 17", osVersion: "26.5", physical: false, platform: "ios" },
  });
  await registry.transitionDevice(
    device.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
  );
  return device.id;
}

/** why: the seed events the settler emitted, in order. */
export function seedEvents(rig: SettlerRig) {
  const seen: { event: string; payload: unknown }[] = [];
  rig.harness.bus.subscribeAll((envelope) => {
    if (envelope.event.startsWith("seed.")) {
      seen.push({ event: envelope.event, payload: envelope.payload });
    }
  });
  return seen;
}

export function expectSettled(rig: SettlerRig, expected: readonly string[], name: string): void {
  expect(
    [...rig.ios.settles, ...rig.android.settles].map((call) => call.sourceId),
    name,
  ).toEqual(expected);
}

/** why: a creation reservation the way a lease takes it, so the settler sees a boot under way. */
export function leaseReservation(rig: SettlerRig) {
  const attempt = rig.capacity.tryReserveProvisioning({ mode: "full", platform: "ios" }, []);
  if (!attempt.ok) throw new Error("the test's reservation was refused");
  return attempt.reservation;
}

/** why: a driver call the test holds open and then ends, as a settle that takes minutes does. */
export function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, reject, resolve };
}

export const settledResult = (sourceId: string): DriverSettleResult => ({
  reason: "idle",
  settledAfterMs: 181_000,
  sizeBytes: 1_800_000_000,
  sourceId: `${sourceId}-settled`,
});

export const iphoneSpec: VirtualSpec = {
  model: "iPhone 17",
  osVersion: "26.5",
  physical: false,
  platform: "ios",
};

/** why: the way a requester asks for a component's removal; a dry run runs every check and removes nothing. */
export const dryRemove = (rig: SettlerRig) =>
  rig.harness.installer.remove({
    dryRun: true,
    platform: "ios",
    requesterId: "tok_admin",
    version: "26.5",
  });

/** why: the registry record that makes the installer the owner of the preinstalled 26.5, so a removal reaches its in-use check. */
export const ownIos = (rig: SettlerRig) =>
  rig.harness.registry.recordComponent({
    installedAt: 1_000,
    platform: "ios",
    receipt: { preinstalled: "26.5" },
    version: "26.5",
  });

/** why: the figure core's capacity keeps for creations under way. */
export const reserved = (rig: SettlerRig): number =>
  rig.capacity.runningCapacity([]).global.reserved;
