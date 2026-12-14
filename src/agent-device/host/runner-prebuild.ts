import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import { isVersionAtLeast, MIN_RUNNER_PREBUILD_VERSION } from "../shared/compatibility.js";
import type { AgentDeviceAvailability, AgentDevicePlatform } from "./agent-device-supervisor.js";
import { findAgentDevice, pathVariableOf } from "./install.js";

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

const BUILD_LIMIT_MS = 10 * 60_000;

/** why: builds agent-device's iOS simulator runner once at start, so the first `open` does not wait for it. */
export class RunnerPrebuild {
  readonly #o: RunnerPrebuildOptions;

  constructor(options: RunnerPrebuildOptions) {
    this.#o = options;
  }

  #running: Promise<void> | undefined;
  readonly #stopSignal = new AbortController();

  async run(): Promise<void> {
    this.#running = this.#run();
    await this.#running;
  }

  /** why: agent-device cancels a build whose caller is gone, so ending the command ends the build too. */
  async stop(): Promise<void> {
    this.#stopSignal.abort();
    await this.#running;
  }

  async #run(): Promise<void> {
    const o = this.#o;
    const daemon = o.supervisor.availability();
    if (o.hostPlatform !== "darwin" || !o.platforms.includes("ios")) return;
    if (daemon.state !== "running" || this.#stopSignal.signal.aborted) return;
    if (!isVersionAtLeast(daemon.version, MIN_RUNNER_PREBUILD_VERSION)) {
      o.logger.info(
        `agent-device: found ${daemon.version}, need ${MIN_RUNNER_PREBUILD_VERSION} or later to build the iOS runner ahead of time; the first open builds it`,
      );
      return;
    }
    try {
      o.logger.info(await this.#build());
    } catch (error) {
      if (this.#stopSignal.signal.aborted) return;
      o.logger.warn(
        `agent-device: could not build the iOS runner ahead of time (${errorMessage(error)}); the first open builds it`,
      );
    }
  }

  async #build(): Promise<string> {
    const o = this.#o;
    const install = await findAgentDevice(
      o.filesystem,
      o.config.command,
      pathVariableOf(o.baseEnvironment),
      o.hostPlatform,
    );
    if (!install.ok) throw new Error(install.message);
    const folder = `${o.home}/agent-device-runner-build`;
    await o.filesystem.mkdirp(folder, { mode: 0o700 });
    await o.filesystem.writeFileAtomic(`${folder}/config.json`, "{}");
    const startedAt = o.clock.now();
    const stdout = await this.#prepare(install.realPath, folder);
    if (artifactOf(stdout) === "valid") return "agent-device: the iOS runner is already built";
    const seconds = Math.floor((o.clock.now() - startedAt) / 1_000);
    return `agent-device: built the iOS runner in ${String(seconds)} s`;
  }

  async #prepare(cli: string, folder: string): Promise<string> {
    const o = this.#o;
    const limit = new AbortController();
    // why: the scripted runner has no clock, so the limit is a timer on the worker's clock that aborts the command.
    const timer = o.clock.setTimer(BUILD_LIMIT_MS, () => limit.abort());
    try {
      const result = await o.processRunner.run(
        o.nodePath,
        [
          cli,
          "prepare",
          "ios-runner",
          "--build-only",
          "--platform",
          "ios",
          "--timeout",
          String(BUILD_LIMIT_MS),
          "--json",
        ],
        {
          cwd: folder,
          env: this.#environment(folder),
          signal: AbortSignal.any([limit.signal, this.#stopSignal.signal]),
          timeoutMs: BUILD_LIMIT_MS,
        },
      );
      if (result.endedBy !== undefined) throw new Error("not built within 10 min");
      if (result.code !== 0) {
        throw new Error(`prepare ios-runner exited with code ${String(result.code)}`);
      }
      return result.stdout;
    } finally {
      o.clock.cancel(timer);
    }
  }

  /** why: the build runs in an agent-device daemon of its own (ADR 0116 §5) that keeps nothing of the operator's, sees no iOS simulator, as the set it is given is never made, and exits a minute after the build. */
  #environment(folder: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(this.#o.baseEnvironment)) {
      if (!key.startsWith("AGENT_DEVICE_")) env[key] = value;
    }
    return {
      ...env,
      AGENT_DEVICE_CONFIG: `${folder}/config.json`,
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "60000",
      AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET: `${folder}/no-ios-devices`,
      AGENT_DEVICE_STATE_DIR: `${folder}/state`,
    };
  }
}

function artifactOf(stdout: string): "rebuilt" | "valid" {
  let artifact: unknown;
  try {
    artifact = (JSON.parse(stdout) as { data?: { artifact?: unknown } } | null)?.data?.artifact;
  } catch {
    throw new Error("prepare ios-runner printed no JSON");
  }
  if (artifact === "rebuilt" || artifact === "valid") return artifact;
  throw new Error("prepare ios-runner did not say whether it built the runner");
}
