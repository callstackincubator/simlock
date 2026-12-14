import { BackendRejectedError, type BackendRejection } from "../../driver-api/index.js";
import type { Clock, TimerHandle } from "../../ports/clock/index.js";
import type { AndroidBackend, AndroidBackendEntry } from "./backend.js";

const CHECK_INTERVAL_MS = 30_000;

/** why: one backend an operator listed: how to start it, which a start that fails with `BackendRejectedError` says why. */
export interface BackendStarter {
  readonly id: string;
  readonly imageTags: boolean;
  start(): Promise<AndroidBackend>;
}

export interface BackendSupervisorOptions {
  readonly clock: Clock;
  readonly starters: readonly BackendStarter[];
  readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  readonly onStarted?: (backend: string) => void;
}

/** why: ADR 0102 §4: a backend that cannot start costs only itself, and is tried again every 30 s; each listed backend says why it is not running once per reason, and says when it starts. */
export class BackendSupervisor {
  readonly #options: BackendSupervisorOptions;
  readonly #running = new Map<string, AndroidBackend>();
  readonly #reasons = new Map<string, BackendRejection["payload"]["reason"]>();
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
      if (rejection !== undefined) rejections.push(rejection);
    }
    this.#arm();
    return rejections;
  }

  entries(): readonly AndroidBackendEntry[] {
    return this.#options.starters.flatMap((starter) => {
      const backend = this.#running.get(starter.id);
      return backend === undefined
        ? []
        : [{ backend, id: starter.id, imageTags: starter.imageTags }];
    });
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.cancel(this.#timer);
  }

  async #tryStart(starter: BackendStarter): Promise<BackendRejection | undefined> {
    try {
      this.#running.set(starter.id, await starter.start());
      this.#reasons.delete(starter.id);
      return undefined;
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      this.#reasons.set(starter.id, error.reason);
      return {
        event: "driver.backend-rejected",
        payload: {
          backend: starter.id,
          message: error.message,
          platform: "android",
          reason: error.reason,
        },
      };
    }
  }

  #arm(): void {
    if (this.#stopped || this.#options.starters.length === 0) return;
    this.#timer = this.#options.clock.setTimer(CHECK_INTERVAL_MS, () => {
      void this.#check().finally(() => this.#arm());
    });
  }

  async #check(): Promise<void> {
    for (const starter of this.#options.starters) {
      if (this.#running.has(starter.id)) continue;
      const before = this.#reasons.get(starter.id);
      const rejection = await this.#tryStart(starter);
      if (this.#stopped) return;
      if (rejection === undefined) this.#options.onStarted?.(starter.id);
      else if (rejection.payload.reason !== before) this.#options.onRejected?.(rejection.payload);
    }
  }
}
