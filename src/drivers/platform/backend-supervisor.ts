import {
  BackendRejectedError,
  type BackendRejection,
  type Platform,
  type PlatformBackend,
} from "../../driver-api/index.js";
import type { Clock, TimerHandle } from "../../ports/clock/index.js";

const CHECK_INTERVAL_MS = 30_000;

type Reason = BackendRejection["payload"]["reason"];

/** why: one backend a platform loads: how to start it. A start that fails with `BackendRejectedError` says why; any other error fails the start. */
export interface BackendStarter {
  readonly id: string;
  /** why: ADR 0102 §4: loaded for cleanup only: never an entry of the operator's list, never said to be rejected, and a start at a later 30 s check tells `onDrainedStarted`. */
  readonly drained?: boolean;
  start(): Promise<PlatformBackend>;
}

/** why: one running backend of the platform driver, in the order its starter was given. */
export interface BackendEntry {
  readonly id: string;
  readonly backend: PlatformBackend;
}

export interface BackendSupervisorOptions {
  readonly clock: Clock;
  readonly platform: Platform;
  readonly starters: readonly BackendStarter[];
  readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  readonly onStarted?: (backend: string) => void;
  readonly onDrainedStarted?: (backend: string) => void;
}

/** why: ADR 0102 §7: a backend that cannot start costs only itself, and is tried again every 30 s; a running one is checked as often; each says why it is not running once per reason, and says when it starts. */
export class BackendSupervisor {
  readonly #options: BackendSupervisorOptions;
  // why: keyed by the starter, not its id: the default backend may be listed and rejected while its drained load runs.
  readonly #running = new Map<BackendStarter, PlatformBackend>();
  // why: a backend taken out of service still holds what it opened, so a stop disposes every one that ever started.
  readonly #everStarted = new Set<PlatformBackend>();
  // why: the reason the operator was last told for a backend that is not running, so one reason is said once.
  readonly #said = new Map<string, Reason>();
  #timer: TimerHandle | undefined;
  #stopped = false;

  constructor(options: BackendSupervisorOptions) {
    this.#options = options;
  }

  #rejectionOf(id: string, error: BackendRejectedError): BackendRejection {
    return {
      event: "driver.backend-rejected",
      payload: {
        backend: id,
        message: error.message,
        platform: this.#options.platform,
        reason: error.reason,
      },
    };
  }

  /** why: the first pass runs in list order and answers the rejections for the daemon to emit once it serves; the checks after it report through the callbacks. */
  async start(): Promise<readonly BackendRejection[]> {
    const rejections: BackendRejection[] = [];
    for (const starter of this.#options.starters) {
      const rejection = await this.#tryStart(starter);
      if (rejection === undefined || starter.drained === true) continue;
      this.#said.set(starter.id, rejection.payload.reason);
      rejections.push(rejection);
    }
    this.#arm();
    return rejections;
  }

  /** why: the listed backends that run now, in the order they were given. */
  entries(): readonly BackendEntry[] {
    return this.#loaded(false);
  }

  /** why: ADR 0102 §4: the drained backends that run now, which serve the verbs of the devices they made and make none. */
  drainedEntries(): readonly BackendEntry[] {
    return this.#loaded(true);
  }

  /** why: every backend that ever started, listed or drained, running or not now, so a stop disposes each one, a drained twin of a listed default backend included. */
  started(): readonly PlatformBackend[] {
    return [...this.#everStarted];
  }

  /** why: ids the platform loads that do not run now, whether they never started or stopped. */
  notRunning(): readonly string[] {
    return this.#idsNotRunning(false);
  }

  /** why: drained ids that do not run now: their devices are unreadable, never gone. */
  drainedNotRunning(): readonly string[] {
    return this.#idsNotRunning(true);
  }

  #loaded(drained: boolean): readonly BackendEntry[] {
    return this.#options.starters.flatMap((starter) => {
      const backend = this.#running.get(starter);
      return backend === undefined || (starter.drained === true) !== drained
        ? []
        : [{ backend, id: starter.id }];
    });
  }

  #idsNotRunning(drained: boolean): readonly string[] {
    return this.#options.starters
      .filter((starter) => (starter.drained === true) === drained && !this.#running.has(starter))
      .map((starter) => starter.id);
  }

  /** why: a call that learned the engine is gone takes the backend out of service at once, without waiting for the next check. */
  markDown(id: string, error: BackendRejectedError): void {
    const starter = this.#options.starters.find(
      (candidate) => candidate.id === id && this.#running.has(candidate),
    );
    if (starter !== undefined) this.#takeDown(starter, error);
  }

  #takeDown(starter: BackendStarter, error: BackendRejectedError): void {
    this.#running.delete(starter);
    // why: ADR 0102 §4: a drained backend is never reported, so its engine going away says nothing.
    if (starter.drained !== true) this.#say(this.#rejectionOf(starter.id, error));
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.cancel(this.#timer);
  }

  async #tryStart(starter: BackendStarter): Promise<BackendRejection | undefined> {
    try {
      const started = await starter.start();
      this.#everStarted.add(started);
      this.#running.set(starter, started);
      if (starter.drained !== true) this.#said.delete(starter.id);
      return undefined;
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      return this.#rejectionOf(starter.id, error);
    }
  }

  #say(rejection: BackendRejection): void {
    const { backend, reason } = rejection.payload;
    if (this.#said.get(backend) === reason) return;
    this.#said.set(backend, reason);
    this.#options.onRejected?.(rejection.payload);
  }

  #arm(): void {
    if (this.#stopped || this.#options.starters.length === 0) return;
    this.#timer = this.#options.clock.setTimer(CHECK_INTERVAL_MS, () => {
      void this.#check().finally(() => this.#arm());
    });
  }

  async #check(): Promise<void> {
    for (const starter of this.#options.starters) {
      const backend = this.#running.get(starter);
      if (backend === undefined) await this.#retry(starter);
      else await this.#verify(starter, backend);
    }
  }

  async #retry(starter: BackendStarter): Promise<void> {
    const rejection = await this.#tryStart(starter);
    if (this.#stopped) return;
    if (rejection === undefined) {
      if (starter.drained === true) this.#options.onDrainedStarted?.(starter.id);
      else this.#options.onStarted?.(starter.id);
    } else if (starter.drained !== true) this.#say(rejection);
  }

  async #verify(starter: BackendStarter, backend: PlatformBackend): Promise<void> {
    try {
      await backend.check?.();
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      // why: by the starter that was checked and not by its id, which the default backend's drained twin shares.
      this.#takeDown(starter, error);
    }
  }
}
