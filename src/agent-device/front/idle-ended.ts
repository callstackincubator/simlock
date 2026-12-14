import type { Clock } from "../../ports/clock/index.js";

const MAX_REMEMBERED = 1024;

/**
 * why: S2 (ADR 0094), the ids of the worker's leases that ended idle, so a command on one answers why; the lease is gone from simlock, and
 * only this set tells an idle end from any other. Memory only: after a restart a command is forwarded as before. An id is forgotten after
 * `retentionMs` (`lease.maxTtlMs`, as long as a gateway routes a dropped lease) or as the oldest past 1024.
 */
export class IdleEndedLeases {
  readonly #endedAt = new Map<string, number>();

  constructor(
    private readonly clock: Clock,
    private readonly retentionMs: number,
  ) {}

  add(leaseId: string): void {
    this.#endedAt.delete(leaseId);
    this.#endedAt.set(leaseId, this.clock.now());
    for (const oldest of this.#endedAt.keys()) {
      if (this.#endedAt.size <= MAX_REMEMBERED) break;
      this.#endedAt.delete(oldest);
    }
  }

  has(leaseId: string): boolean {
    const endedAt = this.#endedAt.get(leaseId);
    if (endedAt === undefined) return false;
    if (this.clock.now() - endedAt <= this.retentionMs) return true;
    this.#endedAt.delete(leaseId);
    return false;
  }
}
