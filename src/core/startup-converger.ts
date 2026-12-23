import { type DeviceRecord, type Platform, type VirtualDevice } from "../driver-api/index.js";
import { type LeaseRecord, mayBeGranted } from "./domain/index.js";
import type { SerializedDecision } from "./domain/index.js";
import type { StartupRead } from "./startup-read.js";

export interface StartupRegistry {
  readonly snapshot: {
    readonly virtualDevices: readonly VirtualDevice[];
    readonly leases: readonly LeaseRecord[];
  };
}

export interface InterruptedReclaimRecovery {
  recoverInterruptedReclaim(device: VirtualDevice): Promise<void>;
}

export interface SpentDeviceDeletion {
  deleteSpent(device: VirtualDevice): Promise<void>;
}

/** why: deletes an idle virtual device of a platform whose `<platform>.virtualDevices` is false (ADR 0084 §2). */
export interface IdleDeviceDeletion {
  /** why: ADR 0102 §4: the backends the worker no longer lists while records name them, whose idle devices go as a phones-only platform's do. */
  readonly backends: readonly { readonly platform: Platform; readonly id: string }[];
  readonly platforms: readonly Platform[];
  deleteIdle(device: VirtualDevice): Promise<void>;
}

/** why: ADR 0103 §3: deletes an unleased ready device a sandboxed worker's startup listing found running without its sandbox, because a ready simulator is granted without a boot. */
export interface UnsandboxedDeviceDeletion {
  deleteUnsandboxed(device: VirtualDevice): Promise<void>;
}

export interface QuarantineRestorer {
  restore(include: (device: DeviceRecord) => boolean): void;
}

export interface DeviceClaimReader {
  isClaimed(deviceId: string): boolean;
}

export interface StartupConvergerOptions {
  readonly claims: DeviceClaimReader;
  readonly decisions: SerializedDecision;
  readonly idleDeletion: IdleDeviceDeletion;
  readonly interruptedReclaimRecovery: InterruptedReclaimRecovery;
  readonly quarantineRestore: QuarantineRestorer;
  readonly registry: StartupRegistry;
  readonly spentDeviceDeletion: SpentDeviceDeletion;
  readonly unsandboxedDeletion: UnsandboxedDeviceDeletion;
}

/**
 * why: convergence never acts on a platform, or a backend of one, the startup read could not list:
 * a `NoDriverError` out of convergence would stop the whole daemon, costing the healthy platform too.
 */
export class StartupConverger {
  constructor(private readonly options: StartupConvergerOptions) {}

  async converge(read: StartupRead): Promise<void> {
    // A `quarantined` device already finished its release-time reclaim, so re-arming its retry
    // timer never races the reclaim recovery below. A device on a platform the read could not
    // list is skipped: a retry that is already due would drive that platform's driver now.
    this.options.quarantineRestore.restore((device) => read.isDeviceReadable(device));
    await this.#recoverInterruptedReclaims(read);
    // After interrupted reclaims: a spent fresh device found `reclaiming` has just been shut
    // down there, and is deleted here along with any the previous process left `shutdown`.
    await this.#deleteSpentDevices(read);
    await this.#deleteIdleDevicesOfOffPlatforms(read);
    await this.#deleteUnsandboxedDevices(read);
  }

  /** why: ADR 0103 §3: only an unleased `ready` device the startup listing marked `sandboxed: false`; a leased one is the health monitor's, and a `ready` one is granted without a boot. */
  async #deleteUnsandboxedDevices(read: StartupRead): Promise<void> {
    const bare = await this.options.decisions.run(() =>
      this.#actionableDevices("ready", read).filter((device) =>
        read
          .reality(device.spec.platform)
          ?.devices.some(
            (observed) =>
              observed.deviceId === device.driverDeviceId && observed.sandboxed === false,
          ),
      ),
    );
    for (const device of bare) {
      await this.options.unsandboxedDeletion.deleteUnsandboxed(device);
    }
  }

  async #deleteIdleDevicesOfOffPlatforms(read: StartupRead): Promise<void> {
    const { backends, platforms } = this.options.idleDeletion;
    if (platforms.length === 0 && backends.length === 0) return;
    const idle = await this.options.decisions.run(() =>
      (["ready", "shutdown"] as const)
        .flatMap((state) => this.#actionableDevices(state, read))
        .filter(
          (device) =>
            platforms.includes(device.spec.platform) ||
            backends.some(
              (backend) =>
                backend.platform === device.spec.platform && backend.id === device.spec.backend,
            ),
        ),
    );
    for (const device of idle) {
      await this.options.idleDeletion.deleteIdle(device);
    }
  }

  async #recoverInterruptedReclaims(read: StartupRead): Promise<void> {
    const interrupted = await this.options.decisions.run(() =>
      this.#actionableDevices("reclaiming", read),
    );
    for (const device of interrupted) {
      await this.options.interruptedReclaimRecovery.recoverInterruptedReclaim(device);
    }
  }

  async #deleteSpentDevices(read: StartupRead): Promise<void> {
    const spent = await this.options.decisions.run(() =>
      this.#actionableDevices("shutdown", read).filter((device) => !mayBeGranted(device)),
    );
    for (const device of spent) {
      await this.options.spentDeviceDeletion.deleteSpent(device);
    }
  }

  /**
   * Devices in `state` that startup may act on: virtual (a physical record is never booted,
   * shut down or destroyed), their platform was read, no lease holds them, and no in-process
   * operation has claimed them. Read inside a decision section.
   */
  #actionableDevices(state: DeviceRecord["state"], read: StartupRead): VirtualDevice[] {
    const snapshot = this.options.registry.snapshot;
    const leasedDeviceIds = new Set(snapshot.leases.map((lease) => lease.deviceId));
    return snapshot.virtualDevices.filter(
      (device) =>
        device.state === state &&
        read.isDeviceReadable(device) &&
        !leasedDeviceIds.has(device.id) &&
        !this.options.claims.isClaimed(device.id),
    );
  }
}
