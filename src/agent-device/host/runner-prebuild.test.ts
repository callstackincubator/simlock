import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../ports/logging/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import type { AgentDeviceAvailability, AgentDevicePlatform } from "./agent-device-supervisor.js";
import { RunnerPrebuild } from "./runner-prebuild.js";
import { home, installAgentDevice, nodePath, realCli } from "./test-agent-device-supervisor.js";

const buildFolder = `${home}/agent-device-runner-build`;
const privateSet = `${buildFolder}/set`;

interface RuntimeSpec {
  readonly isAvailable?: boolean;
  readonly platform?: string;
  readonly version: string;
  readonly families?: readonly string[];
}

function runtimeList(specs: readonly RuntimeSpec[]): string {
  return JSON.stringify({
    runtimes: specs.map(
      ({ families = ["iPad", "iPhone"], isAvailable = true, platform = "iOS", version }) => ({
        identifier: `com.apple.CoreSimulator.SimRuntime.${platform}-${version.replace(".", "-")}`,
        isAvailable,
        platform,
        supportedDeviceTypes: families.map((family) => ({
          identifier: `com.apple.CoreSimulator.SimDeviceType.${family}`,
          productFamily: family,
        })),
        version,
      }),
    ),
  });
}

const runtimes = JSON.stringify({
  runtimes: [
    {
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-18-0",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro", productFamily: "iPad" },
        {
          identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro",
          productFamily: "iPhone",
        },
      ],
      version: "18.0",
    },
  ],
});

function simctl(args: readonly string[], stdout = "", code = 0): ScriptedProcessExpectation {
  return {
    match: { args: ["simctl", ...args], command: "xcrun" },
    result: { code, stderr: "", stdout },
  };
}

function doctor(summary: string): ScriptedProcessExpectation {
  return {
    match: { args: [realCli, "doctor", "--platform", "ios", "--json"], command: nodePath },
    result: {
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        data: { checks: [{ id: "ios-runner-cache", status: "pass", summary }] },
        success: true,
      }),
    },
  };
}

const started =
  "iOS runner build started in the background; the first open gets faster once it completes";
const cached = "iOS runner artifact cached; first open skips the runner build";

const running: AgentDeviceAvailability = {
  baseUrl: "http://127.0.0.1:4310",
  generation: 1,
  leaseMaxTtlMs: 1,
  platforms: ["ios", "android"],
  state: "running",
  token: "t",
  version: "0.21.40",
};

interface Overrides {
  readonly availability?: AgentDeviceAvailability;
  readonly hostPlatform?: NodeJS.Platform;
  readonly platforms?: readonly AgentDevicePlatform[];
}

async function arrange(
  expectations: readonly ScriptedProcessExpectation[],
  overrides: Overrides = {},
) {
  const clock = new FakeClock(1_000_000);
  const filesystem = new MemoryFilesystem();
  await installAgentDevice(filesystem, home, {});
  const sink = new MemoryLogSink();
  const runner = new ScriptedProcessRunner(expectations);
  const prebuild = new RunnerPrebuild({
    baseEnvironment: { HOME: "/home/operator", PATH: "/usr/local/bin:/usr/bin" },
    clock,
    config: { command: "agent-device" },
    filesystem,
    home,
    hostPlatform: overrides.hostPlatform ?? "darwin",
    logger: new JsonLinesLogger({ clock, level: "debug", sink }),
    nodePath,
    platforms: overrides.platforms ?? ["ios", "android"],
    processRunner: runner,
    supervisor: { availability: () => overrides.availability ?? running },
  });
  const finish = async (): Promise<void> => {
    await advanceUntil(clock, prebuild.run(), { stepMs: 1_000, withinMs: 11 * 60_000 });
  };
  const logs = () => sink.records.map(({ level, message }) => `${level} ${message}`);
  const calls = () => runner.calls.map(({ args, command }) => [command, ...args]);
  return { calls, filesystem, finish, logs, runner };
}

function createStep(): ScriptedProcessExpectation {
  return simctl(
    [
      "--set",
      privateSet,
      "create",
      "simlock-runner-build",
      "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro",
      "com.apple.CoreSimulator.SimRuntime.iOS-18-0",
    ],
    "UDID\n",
  );
}

const deleteAll = ["xcrun", "simctl", "--set", privateSet, "delete", "all"];

// why: `RunnerPrebuild` is the seam the spec names (I6); the worker's wiring of it is proved in `worker-runner-prebuild.test.ts`.
describe("RunnerPrebuild", () => {
  it("creates a throwaway simulator in the private set, polls doctor every 5 s until the runner is cached, logs the build time and deletes the throwaway", async () => {
    const cases = [
      { doctors: [started, cached], log: "info agent-device: built the iOS runner in 5 s" },
      {
        doctors: [started, started, started, started, cached],
        log: "info agent-device: built the iOS runner in 20 s",
      },
      { doctors: [cached], log: "info agent-device: the iOS runner is already built" },
    ];
    for (const { doctors, log } of cases) {
      const rig = await arrange([
        simctl(["list", "-j", "runtimes"], runtimes),
        createStep(),
        ...doctors.map(doctor),
        simctl(["--set", privateSet, "delete", "all"]),
      ]);

      await rig.finish();

      expect(rig.logs()).toEqual([log]);
      expect(rig.calls().filter(([, ...args]) => args.includes("doctor"))).toHaveLength(
        doctors.length,
      );
      expect(rig.calls().at(-1)).toEqual(deleteAll);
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

  it("creates the throwaway on the highest available iOS runtime, and with none usable logs that the first open builds and creates nothing", async () => {
    const accepted = await arrange([
      simctl(
        ["list", "-j", "runtimes"],
        runtimeList([
          { version: "17.5" },
          { version: "18.0" },
          { isAvailable: false, version: "26.0" },
          { platform: "watchOS", version: "27.0" },
        ]),
      ),
      simctl([
        "--set",
        privateSet,
        "create",
        "simlock-runner-build",
        "com.apple.CoreSimulator.SimDeviceType.iPhone",
        "com.apple.CoreSimulator.SimRuntime.iOS-18-0",
      ]),
      doctor(cached),
      simctl(["--set", privateSet, "delete", "all"]),
    ]);
    await accepted.finish();
    expect(accepted.logs()).toEqual(["info agent-device: the iOS runner is already built"]);

    const refused: readonly (readonly RuntimeSpec[])[] = [
      [],
      [{ platform: "watchOS", version: "11.0" }],
      [{ isAvailable: false, version: "18.0" }],
      [{ families: ["iPad"], version: "18.0" }],
    ];
    for (const specs of refused) {
      const rig = await arrange([simctl(["list", "-j", "runtimes"], runtimeList(specs))]);

      await rig.finish();

      expect(rig.calls()).toEqual([["xcrun", "simctl", "list", "-j", "runtimes"]]);
      expect(rig.logs()).toEqual([
        "info agent-device: no iOS simulator runtime is installed; the first open builds the iOS runner",
      ]);
    }
  });
});
