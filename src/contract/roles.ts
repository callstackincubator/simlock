/**
 * why: The three daemon session roles form a lattice, not a chain: `agent` mutates its own leases,
 * `viewer` reads the whole fleet without changing it, and `admin` satisfies both. `roleAllows` and
 * `readsEveryLease` live here so both dispatchers share one rule.
 */
export const ROLES = ["agent", "viewer", "admin"] as const;
export type Role = (typeof ROLES)[number];
export type OperationRole = Role | "any";

export function roleAllows(session: Role, required: OperationRole): boolean {
  return session === "admin" || required === "any" || session === required;
}

export function readsEveryLease(role: Role): boolean {
  return role === "admin" || role === "viewer";
}

/**
 * Shape an `authorize` hook is given, per operation call (ADR §1's `ownsLease` example, §4's
 * principal/ownerId comparisons). `principal`/`role` come straight from the session (fixed at
 * `hello` for the connection's lifetime); `ownerId` is a lookup, not a value, because the hook
 * runs before the handler and the only resource identifier available at that point is whatever
 * the input schema already validated (e.g. `leaseId`) -- the dispatcher resolves it against
 * live state (the daemon's registry) at call time. Returns `undefined` for an id the lookup
 * does not recognize; `ownsLease` (below) treats that as authorized on purpose, so the
 * handler's own "unknown resource" error surfaces instead of a misleading `FORBIDDEN`.
 */
export interface AuthorizeContext {
  readonly principal: string;
  readonly role: Role;
  readonly ownerId: (id: string) => string | undefined;
  /**
   * The *requester* a lease is attributed to (`LeaseRecord.requesterId`), as opposed to the
   * session principal that owns it. Both exist because one connection may hold many leases,
   * one per requester (ADR 0003 §4) -- and `device.exec` authorizes on this one, since the
   * caller a gateway proxies for is a requester, not a principal (ADR 0005 §19b/§27). Same
   * "lookup, not a value" shape as `ownerId`, and `undefined` for a lease id nothing knows,
   * which the hooks treat as authorized so a handler's own `UNKNOWN_LEASE` surfaces instead of
   * a misleading `FORBIDDEN`.
   */
  readonly leaseRequesterId: (id: string) => string | undefined;
  /** ADR §4/§9: the session principal that created the pending request identified by
   * `requesterId` -- looked up against the live wait queue, the same "lookup, not a value"
   * shape as `ownerId` above and for the same reason (the only identifier available at
   * `authorize` time is whatever the input schema already validated). Used by `lease.cancel`
   * so a proxy connection (one principal, many `requesterId`s) can cancel what it created,
   * rather than comparing the caller-suppliable `requesterId` to the principal directly.
   * Returns `undefined` for a `requesterId` with no pending request, which `lease.cancel`'s
   * `authorize` hook treats as authorized on purpose -- same convention as `ownsLease` -- so
   * the handler's own `not-found` surfaces instead of a misleading `FORBIDDEN`. */
  readonly pendingRequestOwner: (
    requesterId: string,
    platform?: "ios" | "android",
  ) => string | undefined;
}

/**
 * Builds an `authorize` hook that requires the calling session to either be `admin` (ADR §4:
 * "admin bypasses") or own the resource identified by `getId(input)`. This is the one
 * `authorize` hook this contract declares -- `lease.renew` and `lease.release` both use it (see
 * `operations/operations-leases.ts`); `lease.list`'s ownership is a filter over many records, not a single-id
 * check, so it is not a candidate for this helper and is handled entirely in its handler.
 */
export function ownsLease<Input>(
  getId: (input: Input) => string,
): (input: Input, context: AuthorizeContext) => boolean {
  return (input, context) => {
    if (context.role === "admin") return true;
    const ownerId = context.ownerId(getId(input));
    return ownerId === undefined || ownerId === context.principal;
  };
}
