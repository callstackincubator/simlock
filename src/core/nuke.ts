import type { Platform } from "../driver-api/index.js";
import type { NukeExecutor } from "./core-ports.js";
import type { Registry } from "./registry.js";

export interface NukeOptions {
  readonly executor: NukeExecutor;
  readonly registry: Registry;
}

export interface NukeRunOptions {
  readonly deleteDevices: boolean;
  /** why: names the one platform to reset; absent resets both. */
  readonly platform?: Platform;
}

export class Nuke {
  constructor(private readonly options: NukeOptions) {}

  async run(options: NukeRunOptions): Promise<{
    readonly deletedDevices: readonly string[];
    readonly releasedLeaseIds: readonly string[];
    readonly removedBaselines: readonly string[];
    readonly deletedSeeds: readonly string[];
  }> {
    const { platform } = options;
    const before = this.options.registry.snapshot.devices
      .filter((device) => device.state !== "deleted")
      .filter((device) => platform === undefined || device.spec.platform === platform)
      .map((device) => device.id);
    const { releasedLeaseIds, removedBaselines, deletedSeeds } = await this.options.executor.nuke(
      options.deleteDevices,
      platform,
    );
    const deleted = new Set(
      this.options.registry.snapshot.devices
        .filter((device) => device.state === "deleted")
        .map((device) => device.id),
    );
    return {
      deletedDevices: before.filter((deviceId) => deleted.has(deviceId)),
      releasedLeaseIds,
      removedBaselines,
      deletedSeeds,
    };
  }
}
