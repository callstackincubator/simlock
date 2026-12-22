import { describe, expect, it } from "vitest";
import { JsonLinesLogger } from "../../ports/logging/index.js";
import type { ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { promiseState } from "../../test-support/promise-state.js";
import type { AgentDeviceAvailability, AgentDevicePlatform } from "./agent-device-supervisor.js";
import { RunnerPrebuild } from "./runner-prebuild.js";
import {
  advanceUntil,
  arrange as arrangeSupervisorHarness,
  home,
  nodePath,
  realCli,
} from "./test-agent-device-supervisor.js";

const buildFolder = `${home}/agent-device-runner-build`;
const prepareArgs = [
  realCli,
  "prepare",
  "ios-runner",
  "--build-only",
  "--platform",
  "ios",
  "--timeout",
  "600000",
  "--json",
];

function prepare(stdout: string, code = 0): ScriptedProcessExpectation {
  return {
    match: { args: prepareArgs, command: nodePath },
    result: { code, stderr: "", stdout },
  };
}

const reply = (artifact: string) =>
  JSON.stringify({ data: { action: "ios-runner", artifact, buildOnly: true }, success: true });

const hangingPrepare: ScriptedProcessExpectation = { hangs: true, match: prepare("").match };

const running = (version: string): AgentDeviceAvailability => ({
  baseUrl: "http://127.0.0.1:4310",
  generation: 1,
  leaseMaxTtlMs: 1,
  platforms: ["ios", "android"],
  state: "running",
  token: "t",
  version,
});

interface Overrides {
  readonly baseEnvironment?: NodeJS.ProcessEnv;
  readonly availability?: AgentDeviceAvailability;
  readonly hostPlatform?: NodeJS.Platform;
  readonly platforms?: readonly AgentDevicePlatform[];
}

async function arrange(
  expectations: readonly ScriptedProcessExpectation[],
  overrides: Overrides = {},
) {
  const harness = await arrangeSupervisorHarness({ expectations });
  const { clock, filesystem, runner } = harness;
  const prebuild = new RunnerPrebuild({
    baseEnvironment: overrides.baseEnvironment ?? {
      HOME: "/home/operator",
      PATH: "/usr/local/bin:/usr/bin",
    },
    clock,
    config: { command: "agent-device" },
    filesystem,
    home,
    hostPlatform: overrides.hostPlatform ?? "darwin",
    logger: new JsonLinesLogger({ clock, level: "debug", sink: harness.sink }),
    nodePath,
    platforms: overrides.platforms ?? ["ios", "android"],
    processRunner: runner,
    supervisor: { availability: () => overrides.availability ?? running("0.22.4") },
  });
  const until = (done: () => boolean, withinMs = 11 * 60_000) =>
    advanceUntil(harness, done, withinMs);
  const finish = async (): Promise<void> => {
    const state = promiseState(prebuild.run());
    await until(() => state.state !== "pending");
  };
  const logs = () => harness.sink.records.map(({ level, message }) => `${level} ${message}`);
  const calls = () => runner.calls.map(({ args, command }) => [command, ...args]);
  return { calls, clock, filesystem, finish, logs, prebuild, runner, until };
}

// why: the worker's wiring of `RunnerPrebuild` is proved in `worker-runner-prebuild.test.ts`.
describe("RunnerPrebuild", () => {
  it("builds the runner with one `prepare ios-runner --build-only` and no simctl call, and logs whether it built it or found it built", async () => {
    const cases = [
      { artifact: "rebuilt", log: "info agent-device: built the iOS runner in 0 s" },
      { artifact: "valid", log: "info agent-device: the iOS runner is already built" },
    ];
    for (const { artifact, log } of cases) {
      const rig = await arrange([prepare(reply(artifact))]);

      await rig.finish();

      expect(rig.logs()).toEqual([log]);
      expect(rig.calls()).toEqual([[nodePath, ...prepareArgs]]);
    }
  });

  it("runs nothing and logs nothing when the host is not macOS, iOS is off, or the simulator daemon is not running", async () => {
    const unavailable = (reason: "not-found" | "wrong-version" | "start-failed") =>
      ({ message: "m", reason, remedy: "r", state: "unavailable" }) as const;
    const cases: readonly Overrides[] = [
      { hostPlatform: "linux" },
      { platforms: ["android"] },
      { availability: unavailable("not-found") },
      { availability: unavailable("wrong-version") },
      { availability: unavailable("start-failed") },
      { availability: { state: "off" } },
    ];
    for (const overrides of cases) {
      const rig = await arrange([], overrides);

      await rig.finish();

      expect(rig.calls()).toEqual([]);
      expect(rig.logs()).toEqual([]);
    }
  });

  it("with an agent-device older than 0.22.4 runs nothing and logs one line naming the version it needs", async () => {
    for (const version of ["0.21.40", "0.22.3", "0.22.4-nightly.1"]) {
      const rig = await arrange([], { availability: running(version) });

      await rig.finish();

      expect(rig.calls()).toEqual([]);
      expect(rig.logs()).toEqual([
        `info agent-device: found ${version}, need 0.22.4 or later to build the iOS runner ahead of time; the first open builds it`,
      ]);
    }
  });

  it("logs a warning with the reason when the build fails, and gives up on one that runs for 10 minutes", async () => {
    const cases = [
      { after: 0, reason: "prepare ios-runner exited with code 1", step: prepare("", 1) },
      { after: 0, reason: "prepare ios-runner printed no JSON", step: prepare("Error: boom") },
      {
        after: 0,
        reason: "prepare ios-runner did not say whether it built the runner",
        step: prepare("{}"),
      },
      { after: 600_000, reason: "not built within 10 min", step: hangingPrepare },
    ];
    for (const { after, reason, step } of cases) {
      const rig = await arrange([step]);
      const begun = rig.clock.now();

      await rig.finish();

      expect(rig.clock.now() - begun).toBeGreaterThanOrEqual(after);
      expect(rig.clock.now() - begun).toBeLessThan(after + 1_000);
      expect(rig.logs()).toEqual([
        `warn agent-device: could not build the iOS runner ahead of time (${reason}); the first open builds it`,
      ]);
    }
  });

  it("runs the build in its own private folder with no AGENT_DEVICE_* key of the operator's, and makes no simulator set", async () => {
    const rig = await arrange([prepare(reply("valid"))], {
      baseEnvironment: {
        AGENT_DEVICE_CONFIG: "/operator/agent-device.json",
        AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: "/operator/derived",
        HOME: "/home/operator",
        PATH: "/usr/local/bin:/usr/bin",
      },
    });

    await rig.finish();

    const options = rig.runner.calls[0]?.options;
    expect(options?.cwd).toBe(buildFolder);
    expect(options?.env).toEqual({
      AGENT_DEVICE_CONFIG: `${buildFolder}/config.json`,
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "60000",
      AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET: `${buildFolder}/no-ios-devices`,
      AGENT_DEVICE_STATE_DIR: `${buildFolder}/state`,
      HOME: "/home/operator",
      PATH: "/usr/local/bin:/usr/bin",
    });
    expect(await rig.filesystem.readFile(`${buildFolder}/config.json`)).toBe("{}");
    expect((await rig.filesystem.lstat(buildFolder)).mode & 0o777).toBe(0o700);
    expect(await rig.filesystem.exists(`${buildFolder}/no-ios-devices`)).toBe(false);
    expect(await rig.filesystem.exists(`${buildFolder}/set`)).toBe(false);
  });

  it("ends a running build when it stops, logs no warning for it, and starts none afterwards", async () => {
    const rig = await arrange([hangingPrepare]);
    const build = promiseState(rig.prebuild.run());
    await rig.until(() => rig.calls().length === 1, 1_000);
    const before = rig.clock.now();

    const stopped = promiseState(rig.prebuild.stop());
    await rig.until(() => stopped.state !== "pending", 1_000);

    expect(build.state).toBe("fulfilled");
    expect(rig.clock.now() - before).toBeLessThan(1_000);
    await rig.prebuild.run();
    expect(rig.calls()).toHaveLength(1);
    expect(rig.logs()).toEqual([]);
  });
});
