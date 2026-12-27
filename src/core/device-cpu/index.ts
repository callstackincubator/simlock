import type { EventBus } from "../../bus/index.js";
import type { Clock, TimerHandle } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import {
  descendants,
  PeakCpu,
  type ProcessEntry,
  type ProcessTable,
} from "../../ports/supervision/index.js";
import { type Driver, toDriverDevice, type VirtualDevice } from "../../driver-api/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import type { Registry } from "../registry.js";

const FIRST_MINUTE_MS = 60_000;
const BEAT_MS = 15_000;
const MIN_SPAN_MS = 10_000;
const OPENING_LATE_MS = 5_000;
const CLOSING_LATE_MS = 75_000;

export interface DeviceCpuOptions {
  readonly clock: Clock;
  readonly drivers: readonly Driver[];
  readonly eventBus: EventBus;
  readonly logger: Logger;
  readonly processTable: ProcessTable;
  readonly registry: Registry;
}

export interface DeviceCpuFigures {
  readonly cores?: number;
  readonly firstMinuteSeconds?: number;
}

export interface DeviceCpu {
  start(): void;
  current(deviceId: string): DeviceCpuFigures | undefined;
  dispose(): void;
}

interface Watched {
  peaks: PeakCpu;
  readonly readyAt: number;
  rootPid?: number;
  opening?: { readonly at: number; readonly seconds: number };
  reported: boolean;
  readings: { readonly at: number; readonly seconds: number }[];
  firstMinuteSeconds?: number;
}

/** why: adds the tree under `rootEntry` to the device's sums and keeps the readings `current` needs; returns the CPU-seconds so far. */
function track(
  state: Watched,
  rootEntry: ProcessEntry,
  processes: readonly ProcessEntry[],
  at: number,
): number {
  if (state.rootPid !== undefined && state.rootPid !== rootEntry.pid) {
    // why: another process is the root now (a reboot): the sums start again and the minute under way cannot be seen whole.
    state.peaks = new PeakCpu();
    state.readings = [];
    state.reported = true;
  }
  state.rootPid = rootEntry.pid;
  state.peaks.add(descendants(rootEntry, processes));
  const seconds = state.peaks.total();
  state.readings.push({ at, seconds });
  // why: keep the newest reading that is old enough to be a baseline now, and everything after it.
  const baseline = state.readings.findLastIndex((reading) => at - reading.at >= MIN_SPAN_MS);
  if (baseline > 0) state.readings = state.readings.slice(baseline);
  return seconds;
}

/** why: the opening reading must come soon after ready and the closing one soon after the minute, else the minute was not seen whole and is never reported. */
function firstMinute(
  state: Watched,
  seconds: number,
  at: number,
): { readonly seconds: number; readonly windowMs: number } | undefined {
  if (state.reported) return undefined;
  if (state.opening === undefined) {
    if (at - state.readyAt > OPENING_LATE_MS) state.reported = true;
    else state.opening = { at, seconds };
    return undefined;
  }
  const windowMs = at - state.opening.at;
  if (windowMs < FIRST_MINUTE_MS) return undefined;
  state.reported = true;
  if (windowMs > CLOSING_LATE_MS) return undefined;
  state.firstMinuteSeconds = Math.round((seconds - state.opening.seconds) * 10) / 10;
  return { seconds: state.firstMinuteSeconds, windowMs };
}

/** why: adds up the CPU of each ready or leased virtual device's process tree and reports the first minute once. */
export function createDeviceCpu(options: DeviceCpuOptions): DeviceCpu {
  const watched = new Map<string, Watched>();

  let reading = false;
  let failing = false;
  let disposed = false;
  const timers = new Set<TimerHandle>();

  function later(delayMs: number, callback: () => void): TimerHandle {
    const handle = options.clock.setTimer(delayMs, () => {
      timers.delete(handle);
      callback();
    });
    timers.add(handle);
    return handle;
  }

  /** why: answers whether a read ran; one read runs at a time and none starts with no device watched. */
  async function read(): Promise<boolean> {
    if (reading || disposed || watched.size === 0) return false;
    reading = true;
    try {
      await readOnce();
    } finally {
      reading = false;
    }
    return true;
  }

  /** why: the driver's `cpuRoot` throwing is read as no root (its contract), never as a failed process-list read. */
  function rootOf(
    driver: Driver | undefined,
    device: VirtualDevice,
    processes: readonly ProcessEntry[],
  ): number | undefined {
    try {
      return driver?.cpuRoot?.(toDriverDevice(device), processes);
    } catch {
      return undefined;
    }
  }

  async function readOnce(): Promise<void> {
    const at = options.clock.now();
    const processes = await options.processTable.list({ quick: true });
    if (disposed) return;
    for (const device of options.registry.snapshot.virtualDevices) {
      const state = watched.get(device.id);
      if (state === undefined) continue;
      const driver = options.drivers.find(
        (candidate) => candidate.platform === device.spec.platform,
      );
      const root = rootOf(driver, device, processes);
      const rootEntry = processes.find((entry) => entry.pid === root);
      if (rootEntry === undefined) {
        // why: no root now means no "CPU now": the readings of an earlier root must not stand for it.
        state.readings = [];
        continue;
      }
      const seconds = track(state, rootEntry, processes, at);
      const minute = firstMinute(state, seconds, at);
      if (minute !== undefined) report(device, minute.seconds, minute.windowMs);
    }
  }

  async function tick(): Promise<void> {
    try {
      if ((await read()) && failing) {
        failing = false;
        options.logger.info("device CPU is read again");
      }
    } catch (error: unknown) {
      for (const state of watched.values()) state.readings = [];
      if (failing) return;
      failing = true;
      options.logger.warn("could not read the process list for device CPU", {
        error: errorMessage(error),
      });
    }
  }

  function report(device: VirtualDevice, seconds: number, windowMs: number): void {
    options.eventBus.emit(
      "device.cpu-measured",
      {
        cpuSeconds: seconds,
        deviceId: device.id,
        mode: device.mode,
        model: device.spec.model,
        osVersion: device.spec.osVersion,
        platform: device.spec.platform,
        windowMs,
      },
      "device-cpu",
    );
  }

  let beat: TimerHandle | undefined;

  function arm(): void {
    if (beat !== undefined || watched.size === 0) return;
    beat = later(BEAT_MS, () => {
      beat = undefined;
      void tick();
      arm();
    });
  }

  function sync(known = false): void {
    if (disposed) return;
    const running = options.registry.snapshot.virtualDevices.filter(
      (device) => device.state === "ready" || device.state === "leased",
    );
    for (const id of watched.keys()) {
      if (!running.some((device) => device.id === id)) watched.delete(id);
    }
    for (const device of running) {
      if (watched.has(device.id)) continue;
      watched.set(device.id, {
        peaks: new PeakCpu(),
        readings: [],
        readyAt: options.clock.now(),
        reported: known,
      });
      void tick();
      if (!known) later(FIRST_MINUTE_MS, () => void tick());
    }
    arm();
  }

  return {
    dispose() {
      disposed = true;
      for (const handle of timers) options.clock.cancel(handle);
      timers.clear();
      watched.clear();
    },
    current(deviceId) {
      const state = watched.get(deviceId);
      if (state === undefined) return undefined;
      const latest = state.readings.at(-1);
      const base =
        latest === undefined
          ? undefined
          : state.readings.findLast((reading) => latest.at - reading.at >= MIN_SPAN_MS);
      const figures: { cores?: number; firstMinuteSeconds?: number } = {};
      if (latest !== undefined && base !== undefined) {
        const cores = (latest.seconds - base.seconds) / ((latest.at - base.at) / 1000);
        figures.cores = Math.round(cores * 100) / 100;
      }
      if (state.firstMinuteSeconds !== undefined) {
        figures.firstMinuteSeconds = state.firstMinuteSeconds;
      }
      return figures.cores === undefined && figures.firstMinuteSeconds === undefined
        ? undefined
        : figures;
    },
    start() {
      sync(true);
      options.registry.onCommit(sync);
    },
  };
}
