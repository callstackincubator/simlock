import { type Clock, type Logger, NoopLogger, type TimerHandle } from "../ports/index.js";
import { stableError } from "../core/index.js";

/** why: `isDue` is read inside the decision lock, so a use that arrived while the end waited for it cancels the end. */
export type LeaseIdleHandler = (leaseId: string, isDue: () => boolean) => void | Promise<void>;

interface IdleEntry {
  lastUsedAt: number;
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
    const entry: IdleEntry = { lastUsedAt: this.clock.now(), timer: undefined };
    this.#entries.set(leaseId, entry);
    this.#arm(leaseId, entry);
  }

  /** why: ADR 0094 §5: nothing about use is stored, so a start gives every restored lease a full limit. */
  restore(leases: readonly { readonly id: string }[]): void {
    for (const lease of leases) this.start(lease.id);
  }

  stop(leaseId: string): void {
    const entry = this.#entries.get(leaseId);
    if (entry === undefined) return;
    if (entry.timer !== undefined) this.clock.cancel(entry.timer);
    this.#entries.delete(leaseId);
  }

  dispose(): void {
    for (const leaseId of this.#entries.keys()) this.stop(leaseId);
    this.#disposed = true;
  }

  #arm(leaseId: string, entry: IdleEntry): void {
    if (this.idleAfterMs === 0) return;
    entry.timer = this.clock.setTimer(this.idleAfterMs, () => {
      entry.timer = undefined;
      const isDue = (): boolean =>
        this.#entries.get(leaseId) === entry &&
        entry.lastUsedAt + this.idleAfterMs <= this.clock.now();
      void Promise.resolve(this.onIdle(leaseId, isDue)).catch((error: unknown) => {
        this.#logger.error("lease idle end failed", {
          leaseId,
          step: "idle",
          error: stableError(error),
        });
      });
    });
  }
}
