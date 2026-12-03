import { type Clock, type Logger, NoopLogger, type TimerHandle } from "../ports/index.js";
import { stableError } from "../core/index.js";
import type { LeaseUseState } from "./lease-ports.js";

/** why: `isDue` is read inside the decision lock, so a use that arrived while the end waited for it cancels the end. */
export type LeaseIdleHandler = (leaseId: string, isDue: () => boolean) => void | Promise<void>;

interface IdleEntry {
  holds: number;
  /** why: the clock's own start (the grant, or a daemon start), which counts as no use. */
  startedAt: number;
  lastUsedAt: number | null;
  timer: TimerHandle | undefined;
}

/**
 * why: ADR 0094 §1: the idle clock beside the TTL. It lives in memory only (§5): a start gives every restored
 * lease a full limit again. A limit of `0` is off: no timer is ever armed.
 */
export class LeaseIdleClock {
  readonly #entries = new Map<string, IdleEntry>();
  readonly #logger: Logger;
  #disposed = false;

  constructor(
    private readonly clock: Clock,
    private readonly idleAfterMs: number,
    private readonly onIdle: LeaseIdleHandler,
    logger?: Logger,
  ) {
    this.#logger = logger?.child("lease-idle-clock") ?? new NoopLogger();
  }

  start(leaseId: string): void {
    if (this.#disposed) return;
    this.stop(leaseId);
    const entry: IdleEntry = {
      holds: 0,
      lastUsedAt: null,
      startedAt: this.clock.now(),
      timer: undefined,
    };
    this.#entries.set(leaseId, entry);
    this.#arm(leaseId, entry);
  }

  read(leaseId: string): LeaseUseState | undefined {
    const entry = this.#entries.get(leaseId);
    if (entry === undefined) return undefined;
    const limited = this.idleAfterMs !== 0;
    return {
      ...(limited && entry.holds === 0
        ? { idleDeadline: this.#lastActivity(entry) + this.idleAfterMs }
        : {}),
      ...(limited && entry.holds > 0 ? { inUse: true as const } : {}),
      ...(entry.lastUsedAt === null ? {} : { lastUsedAt: entry.lastUsedAt }),
    };
  }

  /** why: a call that acts on the device restarts the clock (ADR 0094 §2); the timer is not touched, it re-arms for the rest of the limit when it fires. */
  touch(leaseId: string): void {
    const entry = this.#entries.get(leaseId);
    if (entry === undefined) return;
    entry.lastUsedAt = this.clock.now();
  }

  /** why: a command counts for as long as it runs (ADR 0094 §2): the lease is in use until the returned function runs, then its clock restarts. */
  hold(leaseId: string): () => void {
    const entry = this.#entries.get(leaseId);
    if (entry === undefined) return () => undefined;
    entry.holds += 1;
    this.#cancelTimer(entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds -= 1;
      entry.lastUsedAt = this.clock.now();
      if (this.#entries.get(leaseId) === entry) this.#arm(leaseId, entry);
    };
  }

  /** why: ADR 0094 §5: nothing about use is stored, so a start gives every restored lease a full limit. */
  restore(leases: readonly { readonly id: string }[]): void {
    for (const lease of leases) this.start(lease.id);
  }

  stop(leaseId: string): void {
    const entry = this.#entries.get(leaseId);
    if (entry === undefined) return;
    this.#cancelTimer(entry);
    this.#entries.delete(leaseId);
  }

  dispose(): void {
    for (const leaseId of this.#entries.keys()) this.stop(leaseId);
    this.#disposed = true;
  }

  #lastActivity(entry: IdleEntry): number {
    return entry.lastUsedAt ?? entry.startedAt;
  }

  #cancelTimer(entry: IdleEntry): void {
    if (entry.timer !== undefined) this.clock.cancel(entry.timer);
    entry.timer = undefined;
  }

  /** why: the timer fires one limit after the last arming, so a use since then has moved the deadline: it arms again for the rest of the limit, and a lease whose end was refused or failed waits a full limit before the next try. */
  #arm(leaseId: string, entry: IdleEntry): void {
    if (this.idleAfterMs === 0 || entry.holds > 0 || entry.timer !== undefined) return;
    const remaining = this.#lastActivity(entry) + this.idleAfterMs - this.clock.now();
    entry.timer = this.clock.setTimer(remaining > 0 ? remaining : this.idleAfterMs, () => {
      entry.timer = undefined;
      if (this.#entries.get(leaseId) !== entry || entry.holds > 0) return;
      if (this.#lastActivity(entry) + this.idleAfterMs > this.clock.now()) {
        this.#arm(leaseId, entry);
        return;
      }
      const isDue = (): boolean =>
        this.#entries.get(leaseId) === entry &&
        entry.holds === 0 &&
        this.#lastActivity(entry) + this.idleAfterMs <= this.clock.now();
      void Promise.resolve(this.onIdle(leaseId, isDue))
        .catch((error: unknown) => {
          this.#logger.error("lease idle end failed", {
            leaseId,
            step: "idle",
            error: stableError(error),
          });
        })
        .then(() => {
          if (this.#entries.get(leaseId) === entry) this.#arm(leaseId, entry);
        });
    });
  }
}
