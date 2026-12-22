import type { Clock } from "../ports/clock/index.js";
import type { DeviceRecord, ObservedDevice } from "../driver-api/index.js";
import type { LeaseRecord } from "../core/domain/index.js";
import type { StartupRead } from "../core/index.js";
import type { StartupDeviceOutcome, StartupLeaseEnder } from "./lease-release-coordinator.js";

export interface LeaseReconcilerRegistry {
  readonly snapshot: {
    readonly devices: readonly DeviceRecord[];
    readonly leases: readonly LeaseRecord[];
  };
}

export interface LeaseReconcilerOptions {
  readonly clock: Pick<Clock, "now">;
  readonly ender: StartupLeaseEnder;
  readonly registry: LeaseReconcilerRegistry;
}

/**
 * why: ADR 0019 §2 checks every lease on disk against the startup read, and ends those whose device
 * is not running. A device that is `running` keeps its lease, whatever its deadline: restoring
 * the expiry timers afterwards expires an overdue one through the ordinary path. Any other
 * reading ends the lease, as `lease.expired` when its deadline passed while no daemon ran and as
 * `lease.released` with reason `device-lost` otherwise, and the device follows from what the read
 * says of it:
 *
 * - `stopped` or `transitioning` (booting, shutting down, or an Android emulator `adb` cannot
 *   attribute): deleted by the ordinary reclaim (a physical device is cleaned and returned to the pool);
 * - absent from a platform that could be read: marked missing in the same write, nothing to delete;
 * - on a platform that could not be read: its lease ends and the device is left `reclaiming` with no reclaim started, because "I
 *   could not look" is not "the device is gone" and a driver that just failed would likely hang
 *   the reclaim. A later start whose read succeeds recovers it;
 * - of a backend the platform's listing reported unreadable: lease and device untouched.
 *
 * A device is judged by its registry `driverDeviceId`, on its own platform, the key doctor uses.
 * A lease on a physical device is skipped: that device is in no root, so the read says nothing
 * about it (ADR 0022 §7).
 */
export class LeaseReconciler {
  constructor(private readonly options: LeaseReconcilerOptions) {}

  async run(read: StartupRead): Promise<void> {
    const { devices, leases } = this.options.registry.snapshot;
    const now = this.options.clock.now();
    for (const lease of [...leases].sort(byDeadline)) {
      const device = devices.find((candidate) => candidate.id === lease.deviceId);
      // why: A physical device is not in a root a start reads: its lease and its state stay as they
      // are (ADR 0022 §7), and the expiry timers restored next end the lease on its deadline.
      if (device === undefined || device.physical) continue;
      // why: ADR 0102 §7: startup ends none of the leases of a backend its platform's listing
      // reported unreadable; they run to their TTL and the lease that ends waits then.
      if (read.reality(device.spec.platform) !== undefined && !read.isDeviceReadable(device))
        continue;
      const outcome = deviceOutcome(device, read);
      if (outcome === undefined) continue;
      await this.options.ender.endAtStartup(lease.id, {
        device: outcome,
        reason: lease.ttlDeadline <= now ? "expired" : "device-lost",
      });
    }
  }
}

function deviceOutcome(device: DeviceRecord, read: StartupRead): StartupDeviceOutcome | undefined {
  const reality = read.reality(device.spec.platform);
  if (reality === undefined) return "wait";
  const observed: ObservedDevice | undefined = reality.devices.find(
    (candidate) => candidate.deviceId === device.driverDeviceId,
  );
  if (observed === undefined) return "missing";
  return observed.runState === "running" ? undefined : "reclaim";
}

function byDeadline(left: LeaseRecord, right: LeaseRecord): number {
  return left.ttlDeadline - right.ttlDeadline || left.id.localeCompare(right.id);
}
