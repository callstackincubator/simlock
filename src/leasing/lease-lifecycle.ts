import type { DeviceDeletedInitiator, EventBus, EventMap } from "../bus/index.js";
import type { Clock } from "../ports/clock/index.js";
import { type AbsentReason, type DeviceRecord } from "../driver-api/index.js";
import { type LeaseGrant, type LeaseRecord } from "../core/domain/index.js";
import { type ReleasedLease } from "../core/index.js";
import { LeaseExpiryScheduler } from "./lease-expiry-scheduler.js";
import { LeaseIdleClock } from "./lease-idle-clock.js";

export interface LeaseLifecycleRegistry {
  readonly snapshot: {
    readonly devices: readonly DeviceRecord[];
    readonly leases: readonly LeaseRecord[];
  };
  createLease(input: {
    readonly deviceId: string;
    readonly requesterId: string;
    readonly ownerId: string;
    readonly ttlMs: number;
    readonly ttlDeadline: number;
    readonly leaseId?: string;
    readonly runId?: string;
    readonly label?: string;
    readonly except?: readonly string[];
    readonly needs?: readonly string[];
    readonly request?: {
      readonly id: string;
      readonly environment: LeaseGrant["environment"];
      readonly timing: LeaseGrant["timing"];
    };
  }): Promise<LeaseRecord>;
  renewLease(leaseId: string, ttlDeadline: number, ttlMs: number): Promise<LeaseRecord>;
  beginRelease(
    leaseId: string,
    options?: { readonly deferReclaim?: boolean },
  ): Promise<ReleasedLease>;
  endLeaseAndMarkDeviceMissing(
    leaseId: string,
    initiator: DeviceDeletedInitiator,
    announceLeaseEnd: (ended: ReleasedLease) => void,
  ): Promise<ReleasedLease>;
  endLeaseAndMarkDeviceAbsent(
    leaseId: string,
    absentReason: AbsentReason,
    announceLeaseEnd: (ended: ReleasedLease) => void,
  ): Promise<ReleasedLease>;
}

type LeaseEndReason = "explicit" | "killed" | "expired" | "device-lost" | "idle";

export interface LeaseLifecycleOptions {
  readonly clock: Clock;
  readonly eventBus: EventBus;
  readonly expiryScheduler: LeaseExpiryScheduler;
  /** why: absent in a test that builds the lifecycle alone, with no idle limit. */
  readonly idleClock?: LeaseIdleClock;
  readonly registry: LeaseLifecycleRegistry;
  readonly ttl: { readonly defaultMs: number };
}

export class LeaseLifecycle {
  constructor(private readonly options: LeaseLifecycleOptions) {}

  async grant(input: {
    readonly deviceId: string;
    readonly ownerId: string;
    readonly requesterId: string;
    readonly requestId: string;
    /**
     * why: What a repeat of the request answers besides the device and lease: stored with the lease in
     * the one write, so a crash after it cannot leave the request open.
     */
    readonly environment: LeaseGrant["environment"];
    readonly timing: LeaseGrant["timing"];
    readonly source: EventMap["lease.granted"]["source"];
    /** why: ADR 0004 §4: this lease's initial width; `lease.defaultTtlMs` when the request named
     * none. Whatever it resolves to is stored on the record, because that is what a later
     * body-less renew re-applies. */
    readonly ttlMs?: number;
    readonly leaseId?: string;
    readonly runId?: string;
    readonly label?: string;
    /** why: the categories a slim lease keeps running, written to the device in the grant commit (ADR 0066 §4). */
    readonly except?: readonly string[];
    /** why: the slim features the lease needs, written to a virtual device in the grant commit whatever its mode (ADR 0105 §5). */
    readonly needs?: readonly string[];
    readonly fleetRequestId?: string;
  }): Promise<LeaseGrant> {
    const { ttlMs, requestId, environment, timing, source, fleetRequestId, ...createInput } = input;
    const effectiveTtlMs = ttlMs ?? this.options.ttl.defaultMs;
    const lease = await this.options.registry.createLease({
      ...createInput,
      request: { environment, id: requestId, timing },
      ttlMs: effectiveTtlMs,
      ttlDeadline: this.options.clock.now() + effectiveTtlMs,
    });
    const device = this.options.registry.snapshot.devices.find(
      (candidate) => candidate.id === lease.deviceId,
    );
    if (device === undefined)
      throw new Error(`Granted device disappeared from registry: ${lease.deviceId}`);

    // why: ADR 0004's Consequences: `mode` leaves this payload, a deliberate one-off exception to
    // events rule 6 (additive payloads only) taken while the package is 0.x -- there is no mode
    // left to report. `EVENTS.md` records the exception.
    this.options.eventBus.emit(
      "lease.granted",
      {
        deviceId: lease.deviceId,
        leaseId: lease.id,
        requester: lease.requesterId,
        requestId,
        source,
        platform: device.spec.platform,
        ...(device.spec.baseline === undefined ? {} : { baseline: device.spec.baseline }),
        ...(fleetRequestId === undefined ? {} : { fleetRequestId }),
      },
      "lease-lifecycle",
    );
    this.options.expiryScheduler.arm(lease);
    this.options.idleClock?.start(lease.id);
    return { device, environment, lease, timing };
  }

  /**
   * why: The one thing that keeps a lease alive (ADR 0004 §1). An omitted `ttlMs` re-applies the
   * lease's own stored width, never `lease.defaultTtlMs`: a lease granted for four hours keeps
   * its four hours through renewals that do not ask for anything different. A named `ttlMs`
   * changes that width from this renewal on, which is why it is written back to the record.
   * The fallback to `defaultMs` is unreachable for a live lease -- it only covers a lease the
   * snapshot no longer has, whose `renewLease` below is about to throw `UnknownLeaseError`.
   */
  async renew(leaseId: string, ttlMs?: number): Promise<LeaseRecord> {
    const current = this.options.registry.snapshot.leases.find((lease) => lease.id === leaseId);
    const effectiveTtlMs = ttlMs ?? current?.ttlMs ?? this.options.ttl.defaultMs;

    const renewed = await this.options.registry.renewLease(
      leaseId,
      this.options.clock.now() + effectiveTtlMs,
      effectiveTtlMs,
    );
    this.options.eventBus.emit(
      "lease.renewed",
      { leaseId: renewed.id, newDeadline: renewed.ttlDeadline },
      "lease-lifecycle",
    );
    this.options.expiryScheduler.replace(renewed);
    return renewed;
  }

  async beginRelease(
    leaseId: string,
    reason: LeaseEndReason,
    options: { readonly deferReclaim?: boolean } = {},
  ): Promise<ReleasedLease> {
    const released = await this.options.registry.beginRelease(leaseId, options);
    this.#announceEnd(released, reason);
    return released;
  }

  /** why: the lease's fact is emitted after the commit and before the device's `device.deleted`. */
  // fallow-ignore-next-line unused-class-member -- reached through LeaseReleaseCoordinator's lifecycle port.
  async endForMissingDevice(
    leaseId: string,
    reason: "expired" | "device-lost",
  ): Promise<ReleasedLease> {
    return this.options.registry.endLeaseAndMarkDeviceMissing(leaseId, "doctor", (ended) =>
      this.#announceEnd(ended, reason),
    );
  }

  // fallow-ignore-next-line unused-class-member -- reached through LeaseReleaseCoordinator's lifecycle port.
  async endForAbsentDevice(leaseId: string, absentReason: AbsentReason): Promise<ReleasedLease> {
    return this.options.registry.endLeaseAndMarkDeviceAbsent(leaseId, absentReason, (ended) =>
      this.#announceEnd(ended, "device-lost"),
    );
  }

  #announceEnd(released: ReleasedLease, reason: LeaseEndReason): void {
    this.options.expiryScheduler.cancel(released.lease.id);
    this.options.idleClock?.stop(released.lease.id);
    if (reason === "expired") {
      this.options.eventBus.emit(
        "lease.expired",
        {
          deviceId: released.lease.deviceId,
          grantedAt: released.lease.grantedAt,
          leaseId: released.lease.id,
          ownerId: released.lease.ownerId,
        },
        "lease-lifecycle",
      );
    } else {
      this.options.eventBus.emit(
        "lease.released",
        {
          deviceId: released.lease.deviceId,
          grantedAt: released.lease.grantedAt,
          leaseId: released.lease.id,
          ownerId: released.lease.ownerId,
          reason,
        },
        "lease-lifecycle",
      );
    }
  }

  /** why: Re-arms every remaining lease's TTL timer from its own deadline. Startup runs it after the
   * reconciler has ended the leases whose device is not running (ADR 0019): a restart does not
   * prove a holder is dead, so a lease whose device is running is kept, and one whose deadline
   * passed while no daemon ran expires here. */
  restoreExpiryTimers(): Promise<void> {
    this.options.idleClock?.restore(this.options.registry.snapshot.leases);
    return this.options.expiryScheduler.restore(this.options.registry.snapshot.leases);
  }
}
