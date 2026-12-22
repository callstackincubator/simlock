import { readsEveryLease } from "../contract/index.js";
import { isStalledTransition } from "../core/index.js";
import { transitionEnteredAt } from "../core/domain/index.js";
import type { DeviceCpuFigures } from "../core/device-cpu/index.js";
import { type LatestPresence } from "../core/presence/index.js";
import { type DeviceRecord, type PhysicalClass } from "../driver-api/index.js";
import type { LeaseUseState } from "../leasing/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import type { DispatcherOptions } from "./dispatcher-options.js";

// why: an agent token must not learn other principals' leases or requester ids; viewer and admin see all.
export function leasesFor(options: DispatcherOptions, session: DispatchSession) {
  return options.registry.snapshot.leases
    .filter(
      (lease) =>
        (readsEveryLease(session.role) || lease.ownerId === session.principal) &&
        (session.scope === undefined || lease.id === session.scope.leaseId),
    )
    .map((lease) => withUse(options, lease));
}

// why: ADR 0094 §4: every lease record the worker answers shows its use, read as it is now; a lease with no clock shows none.
export function withUse<Lease extends { readonly id: string }>(
  options: Pick<DispatcherOptions, "leases">,
  lease: Lease,
): Lease & LeaseUseState {
  return {
    ...lease,
    ...options.leases.use.read(lease.id),
  };
}

// why: a waiting entry carries no owner, so the queue's recorded owner of its requester on that row's platform decides.
export function waitingFor(options: DispatcherOptions, session: DispatchSession) {
  return options.queue
    .waitingRequests()
    .filter(
      (request) =>
        readsEveryLease(session.role) ||
        options.queue.pendingRequestOwner(request.requesterId, request.spec.platform) ===
          session.principal,
    );
}

export function decorateDevice(
  options: DispatcherOptions,
  device: DeviceRecord,
): DeviceRecord & {
  readonly class?: PhysicalClass;
  readonly servesDefaultMode: boolean;
  readonly presence?: LatestPresence;
  readonly cpu?: DeviceCpuFigures;
  readonly transitionAgeMs?: number;
  readonly stalled?: true;
} {
  // why: `reclaimingSince` only ages a transition: it stays off the wire (`transitionAgeMs` carries it).
  const { reclaimingSince: _internal, ...onTheWire } = device as DeviceRecord & {
    readonly reclaimingSince?: number;
  };
  const presence = device.physical ? options.presence?.(device.driverDeviceId) : undefined;
  const cpu = device.physical ? undefined : options.deviceCpu?.(device.id);
  const decorated = {
    ...onTheWire,
    ...(device.physical ? { class: device.spec.class } : {}),
    ...(presence === undefined ? {} : { presence }),
    ...(cpu === undefined ? {} : { cpu }),
    servesDefaultMode: options.deviceModes.servesDefaultMode(device.spec),
  };
  const enteredAt = transitionEnteredAt(device);
  if (enteredAt === undefined) return decorated;
  const now = options.clock.now();
  return {
    ...decorated,
    transitionAgeMs: now - enteredAt,
    ...(isStalled(options, device, now) ? { stalled: true as const } : {}),
  };
}

function isStalled(options: DispatcherOptions, device: DeviceRecord, now: number): boolean {
  const stalls = options.stalls;
  if (stalls === undefined) return false;
  return isStalledTransition({
    claims: stalls.claims,
    config: options.config.stalledTransition,
    device,
    driver: stalls.drivers.find((driver) => driver.platform === device.spec.platform),
    now,
  });
}
