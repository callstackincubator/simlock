import { BackendRejectedError, type BackendRejection } from "../../driver-api/index.js";
import type { Clock, TimerHandle } from "../../ports/clock/index.js";
import type { AndroidBackend, AndroidBackendEntry } from "./backend.js";

const CHECK_INTERVAL_MS = 30_000;

type Reason = BackendRejection["payload"]["reason"];

/** why: one backend an operator listed: how to start it, which a start that fails with `BackendRejectedError` says why. */
export interface BackendStarter {
  readonly id: string;
  readonly imageTags: boolean;
  /** why: I10: what `baseline save` answers for a device of this backend whether or not it runs; a backend whose devices can be saved leaves it out. */
  readonly saveRefusal?: string;
  /** why: ADR 0102 §4: a backend taken off the list while records name it: loaded for cleanup only, never an entry, never said to be rejected, and a start at a later 30 s check tells `onDrainedStarted`. */
  readonly drained?: boolean;
  start(): Promise<AndroidBackend>;
}

export interface BackendSupervisorOptions {
  readonly clock: Clock;
  readonly starters: readonly BackendStarter[];
  readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  readonly onStarted?: (backend: string) => void;
  readonly onDrainedStarted?: (backend: string) => void;
}

function rejectionOf(id: string, error: BackendRejectedError): BackendRejection {
  return {
    event: "driver.backend-rejected",
    payload: { backend: id, message: error.message, platform: "android", reason: error.reason },
  };
}

/** why: ADR 0102 §7: a backend that cannot start costs only itself, and is tried again every 30 s; a running one is checked as often; each says why it is not running once per reason, and says when it starts. */
export class BackendSupervisor {
  readonly #options: BackendSupervisorOptions;
  readonly #running = new Map<string, AndroidBackend>();
  // why: the reason the operator was last told for a backend that is not running, so one reason is said once.
  readonly #said = new Map<string, Reason>();
  #timer: TimerHandle | undefined;
  #stopped = false;

  constructor(options: BackendSupervisorOptions) {
    this.#options = options;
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

  entries(): readonly AndroidBackendEntry[] {
    return this.#loaded(false);
  }

  /** why: ADR 0102 §4: the drained backends that run now, which serve the verbs of the devices they made and make none. */
  drainedEntries(): readonly AndroidBackendEntry[] {
    return this.#loaded(true);
  }

  /** why: ids the operator listed that do not run now, whether they never started or stopped. */
  notRunning(): readonly string[] {
    return this.#idsNotRunning(false);
  }

  /** why: drained ids that do not run now: their devices are unreadable, never gone. */
  drainedNotRunning(): readonly string[] {
    return this.#idsNotRunning(true);
  }

  #loaded(drained: boolean): readonly AndroidBackendEntry[] {
    return this.#options.starters.flatMap((starter) => {
      const backend = this.#running.get(starter.id);
      return backend === undefined || (starter.drained === true) !== drained
        ? []
        : [{ backend, id: starter.id, imageTags: starter.imageTags }];
    });
  }

  #idsNotRunning(drained: boolean): readonly string[] {
    return this.#options.starters
      .filter((starter) => (starter.drained === true) === drained && !this.#running.has(starter.id))
      .map((starter) => starter.id);
  }

  /** why: I10: the refusal must not wait for the engine, so it is read from the starter of a backend that does not run. */
  saveRefusalOf(id: string): string | undefined {
    return this.#options.starters.find((starter) => starter.id === id)?.saveRefusal;
  }

  /** why: a call that learned the engine is gone takes the backend out of service at once, without waiting for the next check. */
  markDown(id: string, error: BackendRejectedError): void {
    if (!this.#running.delete(id)) return;
    // why: ADR 0102 §4: a drained backend is never reported, so its engine going away says nothing.
    if (!this.#isDrained(id)) this.#say(rejectionOf(id, error));
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.cancel(this.#timer);
  }

  #isDrained(id: string): boolean {
    return this.#options.starters.some((starter) => starter.id === id && starter.drained === true);
  }

  async #tryStart(starter: BackendStarter): Promise<BackendRejection | undefined> {
    try {
      this.#running.set(starter.id, await starter.start());
      this.#said.delete(starter.id);
      return undefined;
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      return rejectionOf(starter.id, error);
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
      const backend = this.#running.get(starter.id);
      if (backend === undefined) await this.#retry(starter);
      else await this.#verify(starter.id, backend);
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

  async #verify(id: string, backend: AndroidBackend): Promise<void> {
    try {
      await backend.check?.();
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      this.markDown(id, error);
    }
  }
}
