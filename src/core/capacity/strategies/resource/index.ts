import type { SystemStats } from "../../../../ports/stats/index.js";
import {
  nonNegativeNumber,
  objectValidator,
  positiveInteger,
} from "../../../../shared/validation/index.js";
import {
  activeDevices,
  canReserveRunning,
  runningCapacity,
  withinDeviceLimit,
  type CapacityLimits,
} from "../../limits.js";
import {
  defineCapacityStrategy,
  type CapacityDecision,
  type CapacityDevice,
  type CapacityPlatform,
  type CapacityStrategy,
  type PlannedCapacityDevice,
  type RamBudget,
  type RunningCapacity,
} from "../../strategy.js";

const GIBIBYTE = 1024 ** 3;
const OS_RAM_RESERVE_BYTES = 4 * GIBIBYTE;
// why: a shut-down device holds no RAM, so it is the one state the budget leaves out.
const SHUTDOWN = "shutdown";

export interface ResourceStrategyOptions {
  readonly limits: CapacityLimits;
  readonly ramBudget: {
    readonly iosBytesPerDevice: number;
    readonly iosSlimBytesPerDevice?: number;
    readonly androidBytesPerDevice: number;
    readonly androidSlimBytesPerDevice?: number;
  };
  /** why: the RAM of a device of a backend that has its own figure; filled by the daemon from the backends' definitions, never an operator key. */
  readonly backendBytesPerDevice?: Readonly<Record<string, number>>;
}

class ResourceCapacityStrategy implements CapacityStrategy {
  constructor(
    private readonly options: ResourceStrategyOptions,
    private readonly systemStats: SystemStats,
  ) {}

  canProvision(
    device: PlannedCapacityDevice,
    devices: readonly CapacityDevice[],
  ): CapacityDecision {
    if (!withinDeviceLimit(device.platform, devices, this.options.limits)) {
      return { ok: false, reason: "device-limit" };
    }

    if (this.#usedBytes(devices) + this.#bytesPerDevice(device) > this.#limitBytes()) {
      return { ok: false, reason: "ram-budget" };
    }

    return { ok: true };
  }

  canBoot(device: CapacityDevice, devices: readonly CapacityDevice[]): CapacityDecision {
    const fullBytes = this.#bytesPerDevice({ ...device, mode: "full" });
    const extraBytes =
      device.state === SHUTDOWN ? fullBytes : fullBytes - this.#bytesPerDevice(device);
    if (extraBytes <= 0) return { ok: true };
    return this.#usedBytes(devices) + extraBytes > this.#limitBytes()
      ? { ok: false, reason: "ram-budget" }
      : { ok: true };
  }

  canReserveRunning(
    platform: CapacityPlatform,
    devices: readonly CapacityDevice[],
    reservations: readonly CapacityPlatform[],
  ): CapacityDecision {
    return canReserveRunning(platform, devices, reservations, this.options.limits);
  }

  runningCapacity(
    devices: readonly CapacityDevice[],
    reservations: readonly CapacityPlatform[],
  ): RunningCapacity {
    return runningCapacity(devices, reservations, this.options.limits);
  }

  deviceLimit(platform: CapacityPlatform): number {
    return this.options.limits[platform].maxDevices;
  }

  ramBudget(devices: readonly CapacityDevice[]): RamBudget {
    const limitBytes = this.#limitBytes();
    const usedBytes = this.#usedBytes(devices);
    return { limitBytes, overLimit: usedBytes > limitBytes, usedBytes };
  }

  #limitBytes(): number {
    return this.systemStats.totalRamBytes() - OS_RAM_RESERVE_BYTES;
  }

  #usedBytes(devices: readonly CapacityDevice[]): number {
    return activeDevices(devices)
      .filter((device) => device.state !== SHUTDOWN)
      .reduce((total, device) => total + this.#bytesPerDevice(device), 0);
  }

  #bytesPerDevice({ backend, platform, mode }: PlannedCapacityDevice): number {
    const own = backend === undefined ? undefined : this.options.backendBytesPerDevice?.[backend];
    if (own !== undefined) return own;
    const budget = this.options.ramBudget;
    const full = platform === "ios" ? budget.iosBytesPerDevice : budget.androidBytesPerDevice;
    if (mode === "full") return full;
    return (
      (platform === "ios" ? budget.iosSlimBytesPerDevice : budget.androidSlimBytesPerDevice) ?? full
    );
  }
}

const limitsValidator = objectValidator({
  maxRunning: positiveInteger,
  ios: objectValidator({ maxDevices: positiveInteger, maxRunning: positiveInteger }),
  android: objectValidator({ maxDevices: positiveInteger, maxRunning: positiveInteger }),
});

const ramBudgetValidator = objectValidator({
  iosBytesPerDevice: nonNegativeNumber,
  iosSlimBytesPerDevice: nonNegativeNumber,
  androidBytesPerDevice: nonNegativeNumber,
  androidSlimBytesPerDevice: nonNegativeNumber,
});

export const resourceOptionValidators = {
  limits: limitsValidator,
  ramBudget: ramBudgetValidator,
};

export const resourceStrategy = defineCapacityStrategy({
  name: "resource" as const,

  defaults(systemStats: SystemStats): ResourceStrategyOptions {
    const cpuCount = systemStats.cpuCount();
    const totalRamGb = systemStats.totalRamBytes() / GIBIBYTE;

    const iosMaxDevices = Math.max(1, Math.floor(cpuCount / 2));
    const androidMaxDevices = Math.max(
      1,
      Math.min(Math.floor(cpuCount / 4), Math.floor(totalRamGb / 8)),
    );

    return {
      limits: {
        maxRunning: iosMaxDevices + androidMaxDevices,
        ios: { maxDevices: iosMaxDevices, maxRunning: iosMaxDevices },
        android: { maxDevices: androidMaxDevices, maxRunning: androidMaxDevices },
      },
      ramBudget: {
        iosBytesPerDevice: 1.5 * GIBIBYTE,
        androidBytesPerDevice: 4 * GIBIBYTE,
      },
    };
  },

  validator: objectValidator(resourceOptionValidators),

  create(options: ResourceStrategyOptions, systemStats: SystemStats): CapacityStrategy {
    return new ResourceCapacityStrategy(options, systemStats);
  },
});
