import type { BackendRejection } from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { AndroidBackend, AndroidBackendEntry } from "./backend.js";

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

export class BackendSupervisor {
  constructor(_options: BackendSupervisorOptions) {}

  async start(): Promise<readonly BackendRejection[]> {
    return [];
  }

  entries(): readonly AndroidBackendEntry[] {
    return [];
  }

  stop(): void {}
}
