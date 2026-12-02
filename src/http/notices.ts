import type { OwnerRoutedFacts } from "../daemon/owner-routed-facts.js";

export type LeaseNotice =
  | { readonly event: "device_unhealthy" }
  | { readonly event: "device_recovered"; readonly attempts: number }
  | { readonly event: "lease_lost"; readonly reason: string };

interface Stamped {
  readonly notice: LeaseNotice;
  readonly grantedAt: number | undefined;
}

interface Listener {
  readonly deliver: (notice: LeaseNotice) => void;
  readonly grantedAt: number | undefined;
}

/**
 * why: Buffers per-lease health facts between renews and fans them out to any live SSE listener.
 * A notice that arrives while a stream is connected is buffered *and* pushed live, so a renew
 * and a stream watching the same lease may each deliver it (at-least-once across channels).
 * The one asymmetry: `subscribe`'s initial flush drains the buffer, so notices from before
 * the stream connected reach only the stream -- they were delivered, just not twice.
 * A notice carries its lease's grant time: a renew and a handover stream (`subscribe` with `grantedAt`) drain only
 * their own grant's notices, and leave a later lease's with the same id buffered; the owner's own stream takes every grant's.
 * `lease.released` / `lease.expired` clear the buffer for that lease afterwards: once the
 * lease is gone, `LeaseCommands.renew` already answers `UNKNOWN_LEASE` before anything here
 * would be read again, so there is nothing left worth retaining.
 *
 * ADR 0003 §8: consumes `OwnerRoutedFacts` -- the same lease-scoped, owner-attributed fact
 * stream the socket path's push routing (`ConnectionPushes.notifyLeaseLost` and friends) is fed
 * from -- rather than subscribing to the raw event bus itself. This class only ever needed the
 * per-lease facts (it doesn't filter by owner; a lease's SSE stream is already gated to its
 * owner at the route level), so it drops the events wholesale-, keying only by `leaseId`.
 */
export class LeaseNoticeBuffer {
  readonly #buffered = new Map<string, Stamped[]>();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #unsubscribe: () => void;

  constructor(facts: OwnerRoutedFacts) {
    this.#unsubscribe = facts.subscribe((fact) => {
      switch (fact.type) {
        case "device-unhealthy":
          this.#push(fact.leaseId, fact.grantedAt, { event: "device_unhealthy" });
          return;
        case "device-recovered":
          this.#push(fact.leaseId, fact.grantedAt, {
            attempts: fact.attempts,
            event: "device_recovered",
          });
          return;
        case "lease-lost":
          this.#push(fact.leaseId, fact.grantedAt, { event: "lease_lost", reason: fact.reason });
          this.#buffered.delete(fact.leaseId);
          return;
      }
    });
  }

  /** why: a renew passes the lease's grant time, so it takes only that grant's notices and leaves an earlier lease's with the same id buffered (ADR 0098 §3). */
  // fallow-ignore-next-line unused-class-member -- called through the app's notice port.
  drain(leaseId: string, grantedAt: number): LeaseNotice[] {
    const buffered = this.#buffered.get(leaseId) ?? [];
    const rest = buffered.filter((stamped) => stamped.grantedAt !== grantedAt);
    if (rest.length === 0) this.#buffered.delete(leaseId);
    else this.#buffered.set(leaseId, rest);
    return buffered.filter((stamped) => stamped.grantedAt === grantedAt).map((s) => s.notice);
  }

  /**
   * why: Live feed for a lease's SSE stream: flushes whatever is already buffered first, so a
   * client that connects after a notice fired doesn't miss it, then pushes future notices.
   * why: a handover stream passes its credential's `grantedAt`: it gets only the notices of that
   * grant, never those of a later lease with the same id (ADR 0098 §3), and leaves the rest buffered.
   */
  // fallow-ignore-next-line unused-class-member -- called through the app's notice port, and by its tests through a test-* harness.
  subscribe(
    leaseId: string,
    deliver: (notice: LeaseNotice) => void,
    grantedAt?: number,
  ): () => void {
    if (grantedAt === undefined) {
      for (const stamped of this.#take(leaseId)) deliver(stamped.notice);
    } else {
      const buffered = this.#buffered.get(leaseId) ?? [];
      const rest = buffered.filter((stamped) => stamped.grantedAt !== grantedAt);
      if (rest.length === 0) this.#buffered.delete(leaseId);
      else this.#buffered.set(leaseId, rest);
      for (const stamped of buffered) if (stamped.grantedAt === grantedAt) deliver(stamped.notice);
    }
    const listener: Listener = { deliver, grantedAt };
    const listeners = this.#listeners.get(leaseId) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(leaseId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(leaseId);
    };
  }

  #take(leaseId: string): Stamped[] {
    const buffered = this.#buffered.get(leaseId) ?? [];
    this.#buffered.delete(leaseId);
    return buffered;
  }

  dispose(): void {
    this.#unsubscribe();
  }

  #push(leaseId: string, grantedAt: number | undefined, notice: LeaseNotice): void {
    const buffered = this.#buffered.get(leaseId) ?? [];
    buffered.push({ grantedAt, notice });
    this.#buffered.set(leaseId, buffered);
    for (const listener of this.#listeners.get(leaseId) ?? []) {
      if (listener.grantedAt === undefined || listener.grantedAt === grantedAt) {
        listener.deliver(notice);
      }
    }
  }
}
