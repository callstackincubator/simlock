import type { LiveLease, LiveLeases } from "../auth/index.js";
import type { Clock } from "../ports/clock/index.js";

interface HeldLease {
  readonly ownerId: string;
  readonly grantedAt: number;
}

// why: a worker knows every lease it granted once its registry loaded, so a lease it lacks has ended.
export function registryLiveLeases(registry: {
  readonly snapshot: { readonly leases: readonly (HeldLease & { readonly id: string })[] };
}): LiveLeases {
  return {
    liveLease: (leaseId): LiveLease => {
      const lease = registry.snapshot.leases.find((candidate) => candidate.id === leaseId);
      return lease === undefined
        ? { state: "ended" }
        : { state: "live", ownerId: lease.ownerId, grantedAt: lease.grantedAt };
    },
  };
}

// why: a gateway's lease index is empty until its workers report, so a lease it lacks inside the rebuild window after its start is unknown, not ended.
export function indexLiveLeases(
  index: { resolve(leaseId: string): HeldLease | undefined },
  clock: Clock,
  startedAt: number,
  rebuildWindowMs: number,
): LiveLeases {
  return {
    liveLease: (leaseId): LiveLease => {
      const entry = index.resolve(leaseId);
      if (entry !== undefined) {
        return { state: "live", ownerId: entry.ownerId, grantedAt: entry.grantedAt };
      }
      return clock.now() - startedAt < rebuildWindowMs ? { state: "unknown" } : { state: "ended" };
    },
  };
}
