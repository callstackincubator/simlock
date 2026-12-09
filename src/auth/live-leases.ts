// why: what auth asks of the daemon about a lease, so a handover credential is read against the lease's own state at every verify.
export type LiveLease =
  | { readonly state: "live"; readonly ownerId: string; readonly grantedAt: number }
  | { readonly state: "ended" }
  | { readonly state: "unknown" };

export interface LiveLeases {
  liveLease(leaseId: string): LiveLease;
}

// why: until the daemon binds its registry or lease index, no lease is known, so no handover credential verifies.
export const UNBOUND_LIVE_LEASES: LiveLeases = { liveLease: () => ({ state: "unknown" }) };
