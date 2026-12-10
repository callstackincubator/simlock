import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { AgentDeviceAvailability, AgentDevicePlatform } from "./agent-device-supervisor.js";

export interface RunnerPrebuildOptions {
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly clock: Clock;
  readonly config: { readonly command: string };
  readonly filesystem: Filesystem;
  readonly home: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly logger: Logger;
  readonly nodePath: string;
  readonly platforms: readonly AgentDevicePlatform[];
  readonly processRunner: ProcessRunner;
  readonly supervisor: { availability(): AgentDeviceAvailability };
}

/** why: builds agent-device's iOS simulator runner once at start, so the first `open` does not wait for it. */
export class RunnerPrebuild {
  constructor(options: RunnerPrebuildOptions) {
    void options;
  }

  async run(): Promise<void> {}

  async stop(): Promise<void> {}
}
