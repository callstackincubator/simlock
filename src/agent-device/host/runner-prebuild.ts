import type { Clock } from "../../ports/clock/index.js";
import {
  type Filesystem,
  isMissingPathError,
  type PathDetails,
} from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessResult, ProcessRunner } from "../../ports/process/index.js";
import type { AgentDeviceAvailability, AgentDevicePlatform } from "./agent-device-supervisor.js";
import { findAgentDevice, pathVariableOf } from "./install.js";

export interface RunnerPrebuildOptions {
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly clock: Clock;
  readonly config: { readonly command: string };
  readonly filesystem: Filesystem;
  readonly home: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly instanceId: string;
  readonly logger: Logger;
  readonly nodePath: string;
  readonly platforms: readonly AgentDevicePlatform[];
  readonly processRunner: ProcessRunner;
  readonly supervisor: { availability(): AgentDeviceAvailability };
  /** why: the user the build folder must belong to; `undefined` on a host with no uids, where the owner is not checked. */
  readonly uid: number | undefined;
}

const MARKER_FILE = ".simlock-owned.json";
const FOLDER_MODE = 0o700;
const MARKER_MODE = 0o600;
const SIMULATOR_NAME = "simlock-runner-build";
const LIST_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const DOCTOR_TIMEOUT_MS = 60_000;
const DELETE_TIMEOUT_MS = 20_000;
const POLL_MS = 5_000;
const STOP_LIMIT_MS = 20_000;
const BUILD_LIMIT_MS = 10 * 60_000;
/** why: the one `doctor` summary that says the runner is built; the other says a build started, or failed (agent-device#5510 tracks a supported way). */
const CACHED_SUMMARY = "iOS runner artifact cached; first open skips the runner build";

interface Runtime {
  readonly identifier: string;
  readonly isAvailable: boolean;
  readonly platform: string;
  readonly supportedDeviceTypes: readonly { identifier: string; productFamily: string }[];
  readonly version: string;
}

interface DoctorReply {
  readonly data: { readonly checks: readonly { id: string; summary: string }[] };
}

function pickRuntime(
  runtimes: readonly Runtime[],
): { readonly runtime: Runtime; readonly deviceType: string } | undefined {
  const usable = runtimes
    .filter((runtime) => runtime.platform === "iOS" && runtime.isAvailable)
    .flatMap((runtime) => {
      const phone = runtime.supportedDeviceTypes.find((type) => type.productFamily === "iPhone");
      return phone === undefined ? [] : [{ deviceType: phone.identifier, runtime }];
    })
    .sort((a, b) =>
      b.runtime.version.localeCompare(a.runtime.version, undefined, { numeric: true }),
    );
  return usable[0];
}

/** why: builds agent-device's iOS simulator runner once at start, so the first `open` does not wait for it. */
export class RunnerPrebuild {
  readonly #o: RunnerPrebuildOptions;

  constructor(options: RunnerPrebuildOptions) {
    this.#o = options;
  }

  #stopped = false;
  #stopDeadline = 0;
  #running: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  readonly #stopSignal = new AbortController();

  async run(): Promise<void> {
    this.#running = this.#run();
    await this.#running;
  }

  /** why: ends the build and waits for the throwaway's deletion, but never past 20 s, inside the stop hook's deadline that two supervisors share. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    const o = this.#o;
    this.#stopped = true;
    this.#stopDeadline = o.clock.now() + STOP_LIMIT_MS;
    this.#stopSignal.abort();
    this.#wake?.();
    if (this.#running === undefined) return;
    let timer: ReturnType<Clock["setTimer"]> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = o.clock.setTimer(STOP_LIMIT_MS, resolve);
    });
    await Promise.race([this.#running, late]);
    if (timer !== undefined) o.clock.cancel(timer);
  }

  async #run(): Promise<void> {
    const o = this.#o;
    if (!this.#eligible()) return;
    const folder = `${o.home}/agent-device-runner-build`;
    let created = false;
    try {
      const install = await findAgentDevice(
        o.filesystem,
        o.config.command,
        pathVariableOf(o.baseEnvironment),
        o.hostPlatform,
      );
      if (!install.ok) throw new Error(install.message);
      const picked = await this.#pickRuntime();
      if (picked === undefined) {
        o.logger.info(
          "agent-device: no iOS simulator runtime is installed; the first open builds the iOS runner",
        );
        return;
      }
      await this.#claimFolder(folder);
      await o.filesystem.writeFileAtomic(`${folder}/config.json`, "{}");
      created = true;
      await this.#createThrowaway(folder, picked);
      await this.#poll(install.realPath, folder);
    } catch (error) {
      if (!this.#stopped) {
        o.logger.warn(
          `agent-device: could not build the iOS runner ahead of time (${messageOf(error)}); the first open builds it`,
        );
      }
    } finally {
      if (created) await this.#deleteThrowaway(folder);
    }
  }

  #eligible(): boolean {
    const o = this.#o;
    return (
      o.hostPlatform === "darwin" &&
      o.platforms.includes("ios") &&
      o.supervisor.availability().state === "running"
    );
  }

  /** why: ADR 0116 §4: the folder is made and marked here, or it already was by this instance; anything else is never adopted. */
  async #claimFolder(folder: string): Promise<void> {
    const { filesystem, instanceId } = this.#o;
    if ((await this.#detailsOf(folder)) === undefined) {
      await filesystem.mkdirp(folder, { mode: FOLDER_MODE });
      await filesystem.writeFileAtomic(
        `${folder}/${MARKER_FILE}`,
        `${JSON.stringify({ instanceId, owner: "simlock", schemaVersion: 1 }, null, 2)}\n`,
        { mode: MARKER_MODE },
      );
    }
    await this.#verify(folder);
  }

  /** why: ADR 0116 §4: before anything is deleted or made in the private set, the folder and the set are real directories of this user and the marker names this instance. */
  async #verify(folder: string): Promise<void> {
    await this.#requireOwnDirectory(folder, "the build folder", true);
    await this.#requireOwnDirectory(`${folder}/set`, "the build folder's simulator set", false);
    await this.#requireMarker(`${folder}/${MARKER_FILE}`);
  }

  async #requireOwnDirectory(path: string, label: string, mustExist: boolean): Promise<void> {
    const details = await this.#detailsOf(path);
    if (details === undefined) {
      if (mustExist) throw new Error(`${label} is missing`);
      return;
    }
    if (details.kind !== "directory") throw new Error(`${label} is not a real directory`);
    if (this.#o.uid !== undefined && details.uid !== this.#o.uid) {
      throw new Error(`${label} is not this user's`);
    }
    if (this.#o.uid !== undefined && (details.mode & 0o077) !== 0) {
      throw new Error(`${label} gives group or other access`);
    }
  }

  async #requireMarker(path: string): Promise<void> {
    let named: unknown;
    let details: PathDetails;
    try {
      const found = await this.#detailsOf(path);
      if (found?.kind !== "file") throw new Error("not a file");
      details = found;
      named = (JSON.parse(await this.#o.filesystem.readFile(path)) as { instanceId?: unknown })
        .instanceId;
    } catch {
      throw new Error(`the build folder has no usable ${MARKER_FILE} marker`);
    }
    if (this.#o.uid !== undefined && details.uid !== this.#o.uid) {
      throw new Error(`${MARKER_FILE} is not this user's`);
    }
    if (this.#o.uid !== undefined && (details.mode & 0o177) !== 0) {
      throw new Error(`${MARKER_FILE} is looser than 0o600`);
    }
    if (named !== this.#o.instanceId) {
      throw new Error("the build folder belongs to another Simlock instance");
    }
  }

  async #detailsOf(path: string) {
    try {
      return await this.#o.filesystem.lstat(path);
    } catch (error) {
      if (isMissingPathError(error)) return undefined;
      throw error;
    }
  }

  async #createThrowaway(
    folder: string,
    picked: { readonly runtime: Runtime; readonly deviceType: string },
  ): Promise<void> {
    const privateSet = `${folder}/set`;
    if (await this.#o.filesystem.exists(privateSet)) await this.#deleteThrowaway(folder);
    // why: `simctl --set` refuses a set path that does not exist, so the set is made, private, before the first create.
    await this.#o.filesystem.mkdirp(privateSet, { mode: FOLDER_MODE });
    await this.#step(
      "simctl create",
      "xcrun",
      [
        "simctl",
        "--set",
        privateSet,
        "create",
        SIMULATOR_NAME,
        picked.deviceType,
        picked.runtime.identifier,
      ],
      CREATE_TIMEOUT_MS,
    );
  }

  async #pickRuntime() {
    let runtimes: readonly Runtime[];
    try {
      const listed = await this.#step(
        "simctl list",
        "xcrun",
        ["simctl", "list", "-j", "runtimes"],
        LIST_TIMEOUT_MS,
      );
      runtimes = (JSON.parse(listed.stdout) as { runtimes: Runtime[] }).runtimes;
    } catch {
      throw new Error("simctl list failed");
    }
    return pickRuntime(runtimes);
  }

  async #poll(cli: string, folder: string): Promise<void> {
    const o = this.#o;
    const environment = this.#environment(folder);
    const startedAt = o.clock.now();
    for (let first = true; ; first = false) {
      const reply = await this.#step(
        "doctor",
        o.nodePath,
        [cli, "doctor", "--platform", "ios", "--json"],
        DOCTOR_TIMEOUT_MS,
        { cwd: folder, env: environment },
      );
      let parsed: Partial<DoctorReply> | null;
      try {
        parsed = JSON.parse(reply.stdout) as Partial<DoctorReply> | null;
      } catch {
        throw new Error("doctor printed no JSON");
      }
      const check = parsed?.data?.checks.find((c) => c.id === "ios-runner-cache");
      if (check === undefined) throw new Error("doctor has no ios-runner-cache check");
      const elapsed = o.clock.now() - startedAt;
      if (check.summary === CACHED_SUMMARY) {
        o.logger.info(
          first
            ? "agent-device: the iOS runner is already built"
            : `agent-device: built the iOS runner in ${String(Math.floor(elapsed / 1_000))} s`,
        );
        return;
      }
      if (elapsed >= BUILD_LIMIT_MS) throw new Error("not built within 10 min");
      await this.#sleep(POLL_MS);
    }
  }

  /** why: the throwaway's agent-device keeps nothing of the operator's, and none of Simlock's own: its config, state and simulator set are the build folder's, and it exits a minute after its last call. */
  #environment(folder: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(this.#o.baseEnvironment)) {
      if (!key.startsWith("AGENT_DEVICE_")) env[key] = value;
    }
    return {
      ...env,
      AGENT_DEVICE_CONFIG: `${folder}/config.json`,
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "60000",
      AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET: `${folder}/set`,
      AGENT_DEVICE_STATE_DIR: `${folder}/state`,
    };
  }

  async #sleep(ms: number): Promise<void> {
    const o = this.#o;
    await new Promise<void>((resolve) => {
      const timer = o.clock.setTimer(ms, resolve);
      this.#wake = () => {
        o.clock.cancel(timer);
        resolve();
      };
    });
    this.#wake = undefined;
  }

  async #deleteThrowaway(folder: string): Promise<void> {
    const privateSet = `${folder}/set`;
    try {
      await this.#verify(folder);
      await this.#step(
        "simctl delete",
        "xcrun",
        ["simctl", "--set", privateSet, "delete", "all"],
        this.#stopped ? Math.max(1, this.#stopDeadline - this.#o.clock.now()) : DELETE_TIMEOUT_MS,
        { survivesStop: true },
      );
    } catch (error) {
      if (this.#stopped) return;
      this.#o.logger.warn(
        `agent-device: could not delete the throwaway simulator: ${messageOf(error)}`,
      );
    }
  }

  /** why: the fake runner has no clock, so the deadline is a timer on the worker's clock that aborts the child; the real runner's `timeoutMs` ends it too. */
  async #step(
    label: string,
    command: string,
    args: readonly string[],
    timeoutMs: number,
    where: {
      readonly cwd?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly survivesStop?: boolean;
    } = {},
  ): Promise<ProcessResult> {
    const o = this.#o;
    const { survivesStop = false, ...options } = where;
    if (this.#stopped && !survivesStop) throw new Error("stopped");
    const controller = new AbortController();
    const timer = o.clock.setTimer(timeoutMs, () => controller.abort());
    let result: ProcessResult;
    try {
      result = await o.processRunner.run(command, args, {
        ...options,
        signal: survivesStop
          ? controller.signal
          : AbortSignal.any([controller.signal, this.#stopSignal.signal]),
        timeoutMs,
      });
    } finally {
      o.clock.cancel(timer);
    }
    if (result.endedBy !== undefined) {
      throw new Error(`${label} timed out after ${String(timeoutMs / 1_000)} s`);
    }
    if (result.code !== 0) throw new Error(`${label} exited with code ${String(result.code)}`);
    return result;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
