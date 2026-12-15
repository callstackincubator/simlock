import type { EventBus } from "../../bus/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import { descendants, PeakCpu, type ProcessTable } from "../../ports/supervision/index.js";
import { type Driver, toDriverDevice, type VirtualDevice } from "../../driver-api/index.js";
import type { Registry } from "../registry.js";

const FIRST_MINUTE_MS = 60_000;

export interface DeviceCpuOptions {
  readonly clock: Clock;
  readonly drivers: readonly Driver[];
  readonly eventBus: EventBus;
  readonly logger: Logger;
  readonly processTable: ProcessTable;
  readonly registry: Registry;
}

export interface DeviceCpu {
  start(): void;
}

interface Watched {
  readonly peaks: PeakCpu;
  opening?: { readonly at: number; readonly seconds: number };
}

/** why: adds up the CPU of each ready or leased virtual device's process tree and reports the first minute once. */
export function createDeviceCpu(options: DeviceCpuOptions): DeviceCpu {
  const watched = new Map<string, Watched>();

  async function read(): Promise<void> {
    const at = options.clock.now();
    const processes = await options.processTable.list();
    for (const device of options.registry.snapshot.virtualDevices) {
      const state = watched.get(device.id);
      if (state === undefined) continue;
      const driver = options.drivers.find(
        (candidate) => candidate.platform === device.spec.platform,
      );
      const root = driver?.cpuRoot?.(toDriverDevice(device), processes);
      const rootEntry = processes.find((entry) => entry.pid === root);
      if (rootEntry === undefined) continue;
      state.peaks.add(descendants(rootEntry, processes));
      const seconds = state.peaks.total();
      if (state.opening === undefined) {
        state.opening = { at, seconds };
      } else if (at - state.opening.at >= FIRST_MINUTE_MS) {
        report(device, seconds - state.opening.seconds, at - state.opening.at);
        watched.delete(device.id);
      }
    }
  }

  function report(device: VirtualDevice, seconds: number, windowMs: number): void {
    options.eventBus.emit(
      "device.cpu-measured",
      {
        cpuSeconds: Math.round(seconds * 10) / 10,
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

  function sync(): void {
    for (const device of options.registry.snapshot.virtualDevices) {
      if (device.state !== "ready" || watched.has(device.id)) continue;
      watched.set(device.id, { peaks: new PeakCpu() });
      void read();
      options.clock.setTimer(FIRST_MINUTE_MS, () => void read());
    }
  }

  return {
    start() {
      options.registry.onCommit(sync);
    },
  };
}
