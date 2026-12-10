import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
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

const SIMULATOR_NAME = "simlock-runner-build";
const LIST_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const DOCTOR_TIMEOUT_MS = 60_000;
const DELETE_TIMEOUT_MS = 20_000;
const POLL_MS = 5_000;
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

  async run(): Promise<void> {
    const o = this.#o;
    if (
      o.hostPlatform !== "darwin" ||
      !o.platforms.includes("ios") ||
      o.supervisor.availability().state !== "running"
    ) {
      return;
    }
    const folder = `${o.home}/agent-device-runner-build`;
    const privateSet = `${folder}/set`;
    const listed = await o.processRunner.run("xcrun", ["simctl", "list", "-j", "runtimes"], {
      timeoutMs: LIST_TIMEOUT_MS,
    });
    const picked = pickRuntime((JSON.parse(listed.stdout) as { runtimes: Runtime[] }).runtimes);
    if (picked === undefined) {
      o.logger.info(
        "agent-device: no iOS simulator runtime is installed; the first open builds the iOS runner",
      );
      return;
    }
    const { deviceType, runtime } = picked;
    const install = await findAgentDevice(
      o.filesystem,
      o.config.command,
      pathVariableOf(o.baseEnvironment),
      o.hostPlatform,
    );
    if (!install.ok) return;
    await o.processRunner.run(
      "xcrun",
      ["simctl", "--set", privateSet, "create", SIMULATOR_NAME, deviceType, runtime.identifier],
      { timeoutMs: CREATE_TIMEOUT_MS },
    );
    const startedAt = o.clock.now();
    let first = true;
    for (;;) {
      const reply = await o.processRunner.run(
        o.nodePath,
        [install.realPath, "doctor", "--platform", "ios", "--json"],
        { timeoutMs: DOCTOR_TIMEOUT_MS },
      );
      const check = (JSON.parse(reply.stdout) as DoctorReply).data.checks.find(
        (c) => c.id === "ios-runner-cache",
      );
      if (check?.summary === CACHED_SUMMARY) break;
      first = false;
      await new Promise<void>((resolve) => o.clock.setTimer(POLL_MS, resolve));
    }
    const seconds = Math.floor((o.clock.now() - startedAt) / 1_000);
    o.logger.info(
      first
        ? "agent-device: the iOS runner is already built"
        : `agent-device: built the iOS runner in ${String(seconds)} s`,
    );
    await o.processRunner.run("xcrun", ["simctl", "--set", privateSet, "delete", "all"], {
      timeoutMs: DELETE_TIMEOUT_MS,
    });
  }

  async stop(): Promise<void> {}
}
