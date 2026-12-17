import type { LeaseRecord } from "./domain/index.js";
import { type Platform, type VirtualDevice, type Driver } from "../driver-api/index.js";
import { virtualDriverDevice } from "./driver-devices.js";
import { type Logger, NoopLogger } from "../ports/logging/index.js";
import type { NukeExecutor } from "./core-ports.js";
import type { SeedSettler } from "./seed-settle/index.js";
import { stableError } from "../shared/stable-error/index.js";

export interface LeaseMaintenance {
  beginMaintenance(): Promise<void>;
  releaseAllDuringMaintenance(reason: "killed", platform?: Platform): Promise<readonly string[]>;
  endMaintenance(): Promise<void>;
}

export interface AcquisitionMaintenance {
  beginMaintenance(): Promise<void>;
  endMaintenance(): Promise<void>;
}

export interface NukeRegistryView {
  readonly snapshot: {
    readonly virtualDevices: readonly VirtualDevice[];
    readonly leases: readonly LeaseRecord[];
  };
}

export interface NukeDeviceLifecycle {
  shutdown(
    target: VirtualDevice,
    initiator: "nuke",
    operation: "nuke",
  ): Promise<VirtualDevice | undefined>;
  destroy(
    target: VirtualDevice,
    initiator: "nuke",
    operation: "nuke",
  ): Promise<VirtualDevice | undefined>;
}

export interface NukeReport {
  readonly releasedLeaseIds: readonly string[];
  readonly removedBaselines: readonly string[];
  readonly deletedSeeds: readonly string[];
}

export interface NukeServiceOptions {
  readonly devices: NukeDeviceLifecycle;
  readonly acquisition: AcquisitionMaintenance;
  readonly leases: LeaseMaintenance;
  /** why: nuke --delete-devices removes every baseline and answers their names. */
  readonly baselines: {
    removeAll(
      platform?: Platform,
      refusedDriver?: (
        platform: Platform,
      ) => Pick<Driver, "destroySource" | "revalidateRoot"> | undefined,
    ): Promise<{
      readonly failure?: unknown;
      readonly left?: readonly string[];
      readonly names: readonly string[];
    }>;
  };
  readonly registry: NukeRegistryView;
  /** why: nuke --delete-devices also deletes the seeds the drivers keep; it names no other source (ADR 0061 §1). */
  readonly drivers: readonly Pick<Driver, "platform" | "listSources" | "destroySource">[];
  /** why: a platform whose driver refused to start (`device-set-changed`, `invalid-device-set`) still has seeds and simulators in Simlock's own set, and nuke --delete-devices deletes them so the operator need not switch the setting back first; the second exception to safety rule 1, with `revalidateRoot` before each simulator destroy, which under the default set re-reads that simulator's mark (ADR 0001 §6, ADR 0128). */
  readonly refusedDrivers?: readonly Pick<
    Driver,
    "platform" | "listSources" | "destroySource" | "listManaged" | "destroy" | "revalidateRoot"
  >[];
  /** why: a refused driver's simulator can also have a registry record (left `reclaiming` by a lease end before the switch); once nuke deleted the simulator the record is written `deleted`, or a start would shut down a simulator that is gone. */
  readonly markMissing?: (deviceId: string) => Promise<unknown>;
  readonly logger?: Logger;
  /** why: a nuke deletes seeds, so no settle runs or swaps a seed while it does (ADR 0090 §2). */
  readonly seedSettler: Pick<SeedSettler, "holdWhile">;
  /** why: nuke starts the warm pool over, so the kinds it learned are not booted back. */
  readonly warmPool: { forget(platform?: Platform): void };
}

/**
 * why: Coordinates the operator reset workflow without addressing driver devices directly, except
 * the set of a refused driver (`refusedDrivers`): it forwards current registry records to lifecycle operations, which perform their own final
 * ownership and claim checks. It asks a driver for its seeds (`listSources`, `destroySource`), never an orphan source, which only `doctor --purge-orphans` deletes, and for a refused driver also its simulators (`listManaged`, `destroy`), each after `revalidateRoot` of it.
 */
export class NukeService implements NukeExecutor {
  #tail: Promise<void> = Promise.resolve();

  readonly #logger: Logger;

  constructor(private readonly options: NukeServiceOptions) {
    this.#logger = options.logger?.child("nuke") ?? new NoopLogger();
  }

  async nuke(deleteDevices: boolean, platform?: Platform): Promise<NukeReport> {
    let release!: () => void;
    const previous = this.#tail;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.options.seedSettler.holdWhile(
        () => this.#runNuke(deleteDevices, platform),
        platform,
      );
    } finally {
      release();
    }
  }

  async #runNuke(deleteDevices: boolean, platform?: Platform): Promise<NukeReport> {
    await this.options.acquisition.beginMaintenance();
    let releaseMaintenanceStarted = false;
    try {
      await this.options.leases.beginMaintenance();
      releaseMaintenanceStarted = true;
      const releasedLeaseIds = await this.options.leases.releaseAllDuringMaintenance(
        "killed",
        platform,
      );
      try {
        this.options.warmPool.forget(platform);
      } catch (error: unknown) {
        this.#logger.error("nuke could not clear the warm pool's record", {
          error: stableError(error),
        });
      }

      for (const device of this.options.registry.snapshot.virtualDevices) {
        if (platform !== undefined && device.spec.platform !== platform) continue;
        try {
          await this.#resetDevice(device, deleteDevices);
        } catch (error: unknown) {
          this.#logger.error("nuke could not reset a device", {
            deviceId: device.id,
            platform: device.spec.platform,
            error: stableError(error),
          });
        }
      }

      return { releasedLeaseIds, ...(await this.#deleteSources(deleteDevices, platform)) };
    } finally {
      try {
        if (releaseMaintenanceStarted) await this.options.leases.endMaintenance();
      } finally {
        await this.options.acquisition.endMaintenance();
      }
    }
  }

  async #deleteSources(
    deleteDevices: boolean,
    platform?: Platform,
  ): Promise<{
    readonly deletedSeeds: readonly string[];
    readonly removedBaselines: readonly string[];
  }> {
    if (!deleteDevices) return { deletedSeeds: [], removedBaselines: [] };
    await this.#destroyRefusedDevices(platform);
    const deletedSeeds = await this.#destroySeeds(platform);
    return { deletedSeeds, removedBaselines: await this.#removeBaselines(platform) };
  }

  /** why: a baseline source that will not delete must not fail the reset; its row is already gone, so every name is reported, and `doctor` lists the source that stayed. */
  async #removeBaselines(platform?: Platform): Promise<readonly string[]> {
    const { failure, left, names } = await this.options.baselines.removeAll(platform, (named) =>
      (this.options.refusedDrivers ?? []).find((driver) => driver.platform === named),
    );
    if (failure !== undefined) {
      this.#logger.error("nuke could not remove every baseline", {
        error: stableError(failure),
        sources: left ?? [],
      });
    }
    return names;
  }

  /** why: a refused driver's simulators are not in the registry the loop above walks, so they are listed from the set itself; the root (under the default set, the simulator's mark) is proven ours again right before each destroy (safety 1) and a simulator that fails that proof or will not delete is skipped and logged, never stopping the rest. */
  async #destroyRefusedDevices(platform?: Platform): Promise<void> {
    for (const driver of this.options.refusedDrivers ?? []) {
      if (platform !== undefined && driver.platform !== platform) continue;
      try {
        for (const device of (await driver.listManaged()).devices) {
          try {
            const target = virtualDriverDevice(device);
            await driver.revalidateRoot(target);
            await driver.destroy(target);
            await this.#markRecordMissing(driver.platform, device.deviceId);
          } catch (error: unknown) {
            this.#logger.error("nuke could not delete a simulator of a refused driver", {
              platform: driver.platform,
              deviceId: device.deviceId,
              error: stableError(error),
            });
          }
        }
      } catch (error: unknown) {
        this.#logger.error("nuke could not read or prove the simulators of a refused driver", {
          platform: driver.platform,
          error: stableError(error),
        });
      }
    }
  }

  /** why: the record of a simulator nuke just deleted ends `deleted` (and is reported so); a failure is logged and the rest goes on. */
  async #markRecordMissing(platform: Platform, driverDeviceId: string): Promise<void> {
    const record = this.options.registry.snapshot.virtualDevices.find(
      (device) =>
        device.driverDeviceId === driverDeviceId &&
        device.spec.platform === platform &&
        device.state !== "deleted",
    );
    if (record === undefined || this.options.markMissing === undefined) return;
    try {
      await this.options.markMissing(record.id);
    } catch (error: unknown) {
      this.#logger.error("nuke could not mark a deleted simulator's record deleted", {
        deviceId: record.id,
        error: stableError(error),
      });
    }
  }

  /** why: one unreadable or stuck seed must not stop the rest of the reset; the seed stays and `doctor` lists it. */
  async #destroySeeds(platform?: Platform): Promise<readonly string[]> {
    const deleted: string[] = [];
    for (const { driver, refused } of this.#seedSets(platform)) {
      try {
        for (const source of await driver.listSources()) {
          if (source.kind !== "seed" || source.orphan === true) continue;
          if (await this.#destroySeed(driver, source.id, refused)) deleted.push(source.id);
        }
      } catch (error: unknown) {
        this.#logger.error("nuke could not list the seeds", {
          platform: driver.platform,
          error: stableError(error),
        });
      }
    }
    return deleted;
  }

  /** why: a refused driver's seeds are proven ours again before each destroy; a running driver's are not. */
  #seedSets(platform?: Platform) {
    const sets = [
      ...this.options.drivers.map((driver) => ({ driver, refused: undefined })),
      ...(this.options.refusedDrivers ?? []).map((driver) => ({ driver, refused: driver })),
    ];
    return sets.filter(({ driver }) => platform === undefined || driver.platform === platform);
  }

  async #destroySeed(
    driver: Pick<Driver, "platform" | "destroySource">,
    sourceId: string,
    refused: Pick<Driver, "revalidateRoot"> | undefined,
  ): Promise<boolean> {
    try {
      await refused?.revalidateRoot();
      await driver.destroySource(sourceId);
      return true;
    } catch (error: unknown) {
      this.#logger.error("nuke could not delete a seed", {
        platform: driver.platform,
        sourceId,
        error: stableError(error),
      });
      return false;
    }
  }

  #canOperate(
    deviceId: string,
    expectedState: "ready" | "shutdown" | "provisioning" | "quarantined",
  ): boolean {
    const current = this.options.registry.snapshot.virtualDevices.find(
      (device) => device.id === deviceId,
    );
    return (
      current?.state === expectedState &&
      !this.options.registry.snapshot.leases.some((lease) => lease.deviceId === deviceId)
    );
  }

  async #resetDevice(device: VirtualDevice, deleteDevices: boolean): Promise<void> {
    if (device.state === "deleted") return;

    const shutdown = await this.#shutdownIfReady(device);
    if (!deleteDevices || (device.state === "ready" && shutdown === undefined)) return;

    const current = this.#currentDestroyable(device.id);
    if (current !== undefined) await this.options.devices.destroy(current, "nuke", "nuke");
  }

  async #shutdownIfReady(device: VirtualDevice): Promise<VirtualDevice | undefined> {
    if (device.state !== "ready" || !this.#canOperate(device.id, "ready")) return undefined;
    return this.options.devices.shutdown(device, "nuke", "nuke");
  }

  #currentDestroyable(deviceId: string): VirtualDevice | undefined {
    const current = this.options.registry.snapshot.virtualDevices.find(
      (device) => device.id === deviceId,
    );
    if (
      current?.state !== "shutdown" &&
      current?.state !== "provisioning" &&
      current?.state !== "quarantined"
    ) {
      return undefined;
    }
    return this.#canOperate(current.id, current.state) ? current : undefined;
  }
}
