import { DispatchError } from "../dispatch/index.js";
import type { EndedLease, LeaseEndParticipant } from "../leasing/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { StreamingProcessHandle } from "../ports/process/index.js";

/**
 * why: How long a stopped `device.exec` child gets between SIGTERM and SIGKILL (ADR 0005 §19e).
 * Fixed rather than derived from `exec.timeoutMs`: it is a termination-cleanup budget, not a
 * fraction of the command's own allowance -- the same reasoning, and the same ten seconds, as
 * `NodeProcessRunner`'s `SIGTERM_TO_SIGKILL_GRACE_MS`.
 */
const EXEC_SIGKILL_GRACE_MS = 10_000;

// why: ADR 0139 §3: `nuke` and a daemon's stop do not wait ten seconds for one command, but it still gets a moment to clean up.
const EXEC_HURRIED_GRACE_MS = 1_000;

// why: past the SIGKILL the runner itself may take five seconds to settle a killed child whose output nobody reads; a reclaim or a stop waits no longer than that for a process the kernel does not end.
const EXEC_SETTLE_MS = 5_000;

type ExecStop =
  | { readonly cause: "lease-ended"; readonly reason: EndedLease["reason"] }
  | { readonly cause: "daemon-stopping" };

/** why: one `device.exec`, from the read of its lease to its answer, so a lease that ends while the command is still being resolved is not missed. */
export class ExecRun {
  /** why: settles when the lease or the daemon ends; it never rejects, so a race reads it as a value. */
  readonly stopRequested: Promise<void>;
  readonly finished: Promise<void>;
  #handle: StreamingProcessHandle | undefined;
  #killAt: number | undefined;
  #killTimer: TimerHandle | undefined;
  #done = false;
  #stop: ExecStop | undefined;
  #hurried = false;
  #announceStop!: () => void;
  #announceFinished!: () => void;

  constructor(
    private readonly clock: Clock,
    readonly lease: { readonly id: string; readonly grantedAt: number },
  ) {
    this.stopRequested = new Promise((resolve) => {
      this.#announceStop = resolve;
    });
    this.finished = new Promise((resolve) => {
      this.#announceFinished = resolve;
    });
  }

  get started(): boolean {
    return this.#handle !== undefined;
  }

  /** why: the answer of a command the lease's end or the daemon's stop ended, or never let start. */
  throwIfStopped(command: string): void {
    const stop = this.#stop;
    if (stop === undefined) return;
    if (stop.cause === "daemon-stopping") throw daemonStopping();
    throw new DispatchError(
      "EXEC_LEASE_ENDED",
      `\`${command}\` was ${this.started ? "stopped" : "not started"}: lease ${this.lease.id} ended (${stop.reason})`,
      { leaseId: this.lease.id, reason: stop.reason },
    );
  }

  attach(handle: StreamingProcessHandle): void {
    this.#handle = handle;
  }

  requestStop(stop: ExecStop, hurried: boolean): void {
    // why: ADR 0139 §4: a command that has exited keeps its exit code; only its last output is still on the way.
    if (this.#handle?.exited === true) return;
    if (hurried) this.#hurried = true;
    if (this.#stop === undefined) {
      this.#stop = stop;
      this.#announceStop();
    }
    this.terminate();
  }

  /** why: SIGTERM first, SIGKILL after a grace window: a tool that ignores the first must not hold this operation, its caller's connection or its device. A second call only ever brings the SIGKILL nearer. */
  terminate(): void {
    const handle = this.#handle;
    if (handle === undefined || this.#done) return;
    const grace = this.#hurried ? EXEC_HURRIED_GRACE_MS : EXEC_SIGKILL_GRACE_MS;
    const killAt = this.clock.now() + grace;
    if (this.#killAt === undefined) killQuietly(handle, "SIGTERM");
    else if (this.#killAt <= killAt) return;
    this.#killAt = killAt;
    if (this.#killTimer !== undefined) this.clock.cancel(this.#killTimer);
    this.#killTimer = this.clock.setTimer(grace, () => killQuietly(handle, "SIGKILL"));
  }

  finish(): void {
    this.#done = true;
    if (this.#killTimer !== undefined) this.clock.cancel(this.#killTimer);
    this.#announceFinished();
  }
}

/** why: ADR 0139: every `device.exec` of this daemon, so the end of a lease and the daemon's stop reach the commands they end. */
export class ExecRuns {
  readonly #runs = new Set<ExecRun>();
  #stopping = false;

  constructor(private readonly clock: Clock) {}

  readonly leaseEnd: LeaseEndParticipant = {
    leaseEnded: async (ended, signal) => {
      // why: a chosen lease id may be granted again, so the grant's time is compared too.
      const runs = [...this.#runs].filter(
        ({ lease }) => lease.id === ended.leaseId && lease.grantedAt === ended.grantedAt,
      );
      if (runs.length === 0) return;
      const stop = (): void => {
        for (const run of runs) {
          run.requestStop({ cause: "lease-ended", reason: ended.reason }, signal.aborted);
        }
      };
      stop();
      signal.addEventListener("abort", stop, { once: true });
      try {
        await this.#settled(runs, EXEC_SIGKILL_GRACE_MS);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  };

  /** why: the run is on record before the first await, so a lease read in the same step cannot end unseen. */
  async during<Result>(
    lease: { readonly id: string; readonly grantedAt: number },
    work: (run: ExecRun) => Promise<Result>,
  ): Promise<Result> {
    // why: a request already past the stopping gate would otherwise start a process nobody ends.
    if (this.#stopping) throw daemonStopping();
    const run = new ExecRun(this.clock, { grantedAt: lease.grantedAt, id: lease.id });
    this.#runs.add(run);
    try {
      return await work(run);
    } finally {
      this.#runs.delete(run);
      run.finish();
    }
  }

  /** why: a child leads its own process group and would outlive the daemon, with no one left to end it with its lease. */
  async stop(): Promise<void> {
    this.#stopping = true;
    const runs = [...this.#runs];
    for (const run of runs) run.requestStop({ cause: "daemon-stopping" }, true);
    await this.#settled(runs, EXEC_HURRIED_GRACE_MS);
  }

  async #settled(runs: readonly ExecRun[], graceMs: number): Promise<void> {
    if (runs.length === 0) return;
    let timer: TimerHandle | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = this.clock.setTimer(graceMs + EXEC_SETTLE_MS, resolve);
    });
    await Promise.race([Promise.all(runs.map((run) => run.finished)), bound]);
    if (timer !== undefined) this.clock.cancel(timer);
  }
}

function daemonStopping(): DispatchError {
  return new DispatchError("DAEMON_STOPPING", "Daemon is stopping");
}

/** why: A child that exited between the timer firing and the signal landing is not an error worth
 * failing the operation over -- the wait on it is about to report how it ended anyway. */
function killQuietly(handle: StreamingProcessHandle, signal: NodeJS.Signals): void {
  try {
    handle.kill(signal);
  } catch {
    // why: Already gone.
  }
}
