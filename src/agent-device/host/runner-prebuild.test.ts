import { describe, expect, it } from "vitest";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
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
const privateSet = `${buildFolder}/set`;
const instanceId = "instance-1";
const uid = process.getuid?.() ?? 0;
const marker = (id: string) =>
  JSON.stringify({ instanceId: id, owner: "simlock", schemaVersion: 1 });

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
  readonly baseEnvironment?: NodeJS.ProcessEnv;
  readonly filesystem?: MemoryFilesystem;
  readonly availability?: AgentDeviceAvailability;
  readonly hostPlatform?: NodeJS.Platform;
  readonly platforms?: readonly AgentDevicePlatform[];
}

async function arrange(
  expectations: readonly ScriptedProcessExpectation[],
  overrides: Overrides = {},
) {
  const harness = await arrangeSupervisorHarness({
    expectations,
    ...(overrides.filesystem === undefined ? {} : { filesystem: overrides.filesystem }),
  });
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
    instanceId,
    logger: new JsonLinesLogger({ clock, level: "debug", sink: harness.sink }),
    nodePath,
    platforms: overrides.platforms ?? ["ios", "android"],
    processRunner: runner,
    supervisor: { availability: () => overrides.availability ?? running },
    uid,
  });
  const until = (done: () => boolean, withinMs = 11 * 60_000) =>
    advanceUntil(harness, done, withinMs);
  const finish = async (): Promise<void> => {
    const state = promiseState(prebuild.run());
    await until(() => state.state !== "pending");
  };
  const logs = () => harness.sink.records.map(({ level, message }) => `${level} ${message}`);
  const calls = () => runner.calls.map(({ args, command }) => [command, ...args]);
  return { calls, clock, filesystem, finish, harness, logs, prebuild, runner, until };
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

// why: a real `mkdirp` makes a folder at the process umask (0o755 under 022); the memory filesystem's own default is 0o700, which would hide a `mkdirp` that forgot the mode.
class UmaskFilesystem extends MemoryFilesystem {
  override mkdirp(
    path: string,
    options: Parameters<MemoryFilesystem["mkdirp"]>[1] = {},
  ): Promise<void> {
    return super.mkdirp(path, { mode: 0o755, ...options });
  }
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
          { version: "9.3" },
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

  it("logs a warning with the reason when the build fails, and deletes the throwaway it created", async () => {
    const list = simctl(["list", "-j", "runtimes"], runtimes);
    const hangs = (step: ScriptedProcessExpectation) => ({ hangs: true, match: step.match });
    const warn = (reason: string) =>
      `warn agent-device: could not build the iOS runner ahead of time (${reason}); the first open builds it`;
    const doctorReply = (stdout: string, code = 0) => ({
      ...doctor(cached),
      result: { code, stderr: "", stdout },
    });
    const deleteStep = simctl(["--set", privateSet, "delete", "all"]);
    const cases: readonly {
      readonly steps: readonly ScriptedProcessExpectation[];
      readonly logs: readonly string[];
      readonly created: boolean;
      readonly after?: number;
    }[] = [
      {
        created: false,
        logs: [warn("simctl list failed")],
        steps: [simctl(["list", "-j", "runtimes"], "", 1)],
      },
      {
        created: false,
        logs: [warn("simctl list failed")],
        steps: [simctl(["list", "-j", "runtimes"], "not json")],
      },
      {
        after: 30_000,
        created: false,
        logs: [warn("simctl list failed")],
        steps: [hangs(list)],
      },
      {
        created: true,
        logs: [warn("simctl create exited with code 1")],
        steps: [list, { ...createStep(), result: { code: 1, stderr: "", stdout: "" } }, deleteStep],
      },
      {
        after: 60_000,
        created: true,
        logs: [warn("simctl create timed out after 60 s")],
        steps: [list, hangs(createStep()), deleteStep],
      },
      {
        created: true,
        logs: [warn("doctor exited with code 1")],
        steps: [list, createStep(), doctorReply("", 1), deleteStep],
      },
      {
        created: true,
        logs: [warn("doctor printed no JSON")],
        steps: [list, createStep(), doctorReply("Error: boom"), deleteStep],
      },
      {
        created: true,
        logs: [warn("doctor has no ios-runner-cache check")],
        steps: [
          list,
          createStep(),
          doctorReply(JSON.stringify({ data: { checks: [] } })),
          deleteStep,
        ],
      },
      {
        after: 60_000,
        created: true,
        logs: [warn("doctor timed out after 60 s")],
        steps: [list, createStep(), hangs(doctor(cached)), deleteStep],
      },
      {
        after: 5_000,
        created: true,
        logs: [
          "info agent-device: built the iOS runner in 5 s",
          "warn agent-device: could not delete the throwaway simulator: simctl delete exited with code 1",
        ],
        steps: [
          list,
          createStep(),
          doctor(started),
          doctor(cached),
          { ...deleteStep, result: { code: 1, stderr: "", stdout: "" } },
        ],
      },
    ];
    for (const { after = 0, created, logs, steps } of cases) {
      const rig = await arrange(steps);
      const begun = rig.clock.now();

      await rig.finish();

      expect(rig.clock.now() - begun).toBeGreaterThanOrEqual(after);
      expect(rig.clock.now() - begun).toBeLessThan(after + 1_000);
      expect(rig.logs()).toEqual(logs);
      expect(rig.calls().at(-1)?.includes("delete")).toBe(created);
    }
  });

  it("gives up on a runner that is still not cached 10 minutes after the first doctor call", async () => {
    const rig = await arrange([
      simctl(["list", "-j", "runtimes"], runtimes),
      createStep(),
      ...Array.from({ length: 121 }, () => doctor(started)),
      simctl(["--set", privateSet, "delete", "all"]),
    ]);
    const begun = rig.clock.now();
    const running = promiseState(rig.prebuild.run());

    await rig.until(() => rig.clock.now() >= begun + 595_000, 600_000);
    expect(rig.logs()).toEqual([]);
    await rig.until(() => running.state !== "pending", 20_000);

    expect(rig.logs()).toEqual([
      "warn agent-device: could not build the iOS runner ahead of time (not built within 10 min); the first open builds it",
    ]);
  });

  it("runs the throwaway's doctor in its build folder with the base environment, no AGENT_DEVICE_* key of the operator's, and the four keys that keep the build private", async () => {
    const filesystem = new UmaskFilesystem();
    const setAtCreate: Promise<number | undefined>[] = [];
    const rig = await arrange(
      [
        simctl(["list", "-j", "runtimes"], runtimes),
        {
          ...createStep(),
          onSpawn: () => {
            setAtCreate.push(
              filesystem.lstat(privateSet).then(
                ({ mode }) => mode & 0o777,
                () => undefined,
              ),
            );
          },
        },
        doctor(cached),
        simctl(["--set", privateSet, "delete", "all"]),
      ],
      {
        filesystem,
        baseEnvironment: {
          AGENT_DEVICE_CONFIG: "/operator/agent-device.json",
          AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: "/operator/derived",
          HOME: "/home/operator",
          PATH: "/usr/local/bin:/usr/bin",
        },
      },
    );

    await rig.finish();

    const options = rig.runner.calls.find(({ args }) => args.includes("doctor"))?.options;
    expect(options?.cwd).toBe(buildFolder);
    expect(options?.env).toEqual({
      AGENT_DEVICE_CONFIG: `${buildFolder}/config.json`,
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "60000",
      AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET: privateSet,
      AGENT_DEVICE_STATE_DIR: `${buildFolder}/state`,
      HOME: "/home/operator",
      PATH: "/usr/local/bin:/usr/bin",
    });
    expect(await rig.filesystem.readFile(`${buildFolder}/config.json`)).toBe("{}");
    expect((await rig.filesystem.lstat(buildFolder)).mode & 0o777).toBe(0o700);
    expect((await rig.filesystem.lstat(privateSet)).mode & 0o777).toBe(0o700);
    expect(await Promise.all(setAtCreate)).toEqual([0o700]);
  });

  it("deletes a simulator an earlier run left in the private set before creating a new one, and keeps the build folder's state", async () => {
    const cases = [
      {
        seed: [".simlock-owned.json", "set/ABC/device.plist", "state/daemon.log"],
        staleDeleted: true,
      },
      { seed: [".simlock-owned.json", "state/daemon.log"], staleDeleted: false },
      { seed: [], staleDeleted: false },
    ];
    for (const { seed, staleDeleted } of cases) {
      const rig = await arrange([
        simctl(["list", "-j", "runtimes"], runtimes),
        ...(staleDeleted ? [simctl(["--set", privateSet, "delete", "all"])] : []),
        createStep(),
        doctor(cached),
        simctl(["--set", privateSet, "delete", "all"]),
      ]);
      for (const file of seed) {
        await rig.filesystem.mkdirp(`${buildFolder}/${file.slice(0, file.lastIndexOf("/"))}`);
        await rig.filesystem.writeFileAtomic(
          `${buildFolder}/${file}`,
          file === ".simlock-owned.json" ? marker(instanceId) : "x",
          file === ".simlock-owned.json" ? { mode: 0o600 } : {},
        );
      }

      await rig.finish();

      const order = rig.calls().map((call) => (call.includes("create") ? "create" : call.at(-2)));
      expect(order.filter((step) => step === "delete" || step === "create")).toEqual(
        staleDeleted ? ["delete", "create", "delete"] : ["create", "delete"],
      );
      expect(rig.logs()).toEqual(["info agent-device: the iOS runner is already built"]);
      expect(await rig.filesystem.exists(`${buildFolder}/state/daemon.log`)).toBe(
        seed.includes("state/daemon.log"),
      );
    }
  });

  it("marks the build folder it makes and builds only in a folder and set that are this instance's real directories, owned by this user, otherwise warning and deleting and building nothing", async () => {
    type Seed = (rig: Awaited<ReturnType<typeof arrange>>) => Promise<void>;
    const seedFolder = async (rig: Awaited<ReturnType<typeof arrange>>, markerText?: string) => {
      await rig.filesystem.mkdirp(`${privateSet}/ABC`, { mode: 0o700 });
      if (markerText !== undefined) {
        await rig.filesystem.writeFileAtomic(`${buildFolder}/.simlock-owned.json`, markerText, {
          mode: 0o600,
        });
      }
    };
    const refusal = (reason: string) =>
      `warn agent-device: could not build the iOS runner ahead of time (${reason}); the first open builds it`;
    const cases: readonly {
      readonly seed: Seed;
      readonly reason?: string;
      readonly stale?: boolean;
    }[] = [
      { seed: async () => {} },
      { seed: (rig) => seedFolder(rig, marker(instanceId)), stale: true },
      {
        reason: "the build folder belongs to another Simlock instance",
        seed: (rig) => seedFolder(rig, marker("instance-2")),
      },
      {
        reason: `the build folder has no usable ${".simlock-owned.json"} marker`,
        seed: (rig) => seedFolder(rig),
      },
      {
        reason: "the build folder is not a real directory",
        seed: async (rig) => {
          await rig.filesystem.mkdirp("/elsewhere/set");
          await rig.filesystem.writeFileAtomic(
            "/elsewhere/.simlock-owned.json",
            marker(instanceId),
            { mode: 0o600 },
          );
          await rig.filesystem.symlink("/elsewhere", buildFolder);
        },
      },
      {
        reason: "the build folder's simulator set is not a real directory",
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          await rig.filesystem.rm(privateSet);
          await rig.filesystem.mkdirp("/elsewhere");
          await rig.filesystem.symlink("/elsewhere", privateSet);
        },
      },
      {
        reason: "the build folder is not this user's",
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(buildFolder, { uid: uid + 1 });
        },
      },
      {
        reason: "the build folder's simulator set is not this user's",
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(privateSet, { uid: uid + 1 });
        },
      },
      {
        reason: "the build folder gives group or other access",
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(buildFolder, { mode: 0o750 });
        },
      },
      {
        reason: "the build folder's simulator set gives group or other access",
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(privateSet, { mode: 0o705 });
        },
      },
      {
        reason: `the build folder has no usable ${".simlock-owned.json"} marker`,
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          await rig.filesystem.rm(`${buildFolder}/.simlock-owned.json`);
          await rig.filesystem.mkdirp("/elsewhere");
          await rig.filesystem.writeFileAtomic("/elsewhere/marker", marker(instanceId), {
            mode: 0o600,
          });
          await rig.filesystem.symlink("/elsewhere/marker", `${buildFolder}/.simlock-owned.json`);
        },
      },
      {
        reason: `.simlock-owned.json is not this user's`,
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(`${buildFolder}/.simlock-owned.json`, { uid: uid + 1 });
        },
      },
      {
        reason: `.simlock-owned.json is looser than 0o600`,
        seed: async (rig) => {
          await seedFolder(rig, marker(instanceId));
          rig.filesystem.defineAttributes(`${buildFolder}/.simlock-owned.json`, { mode: 0o640 });
        },
      },
    ];
    for (const { reason, seed, stale = false } of cases) {
      const rig = await arrange(
        reason === undefined
          ? [
              simctl(["list", "-j", "runtimes"], runtimes),
              ...(stale ? [simctl(["--set", privateSet, "delete", "all"])] : []),
              createStep(),
              doctor(cached),
              simctl(["--set", privateSet, "delete", "all"]),
            ]
          : [simctl(["list", "-j", "runtimes"], runtimes)],
      );
      await seed(rig);

      await rig.finish();

      if (reason === undefined) {
        expect(rig.logs()).toEqual(["info agent-device: the iOS runner is already built"]);
        expect(rig.calls().at(-1)).toEqual(deleteAll);
        expect((await rig.filesystem.lstat(buildFolder)).mode & 0o777).toBe(0o700);
        expect(
          (await rig.filesystem.lstat(`${buildFolder}/.simlock-owned.json`)).mode & 0o777,
        ).toBe(0o600);
        expect(
          JSON.parse(await rig.filesystem.readFile(`${buildFolder}/.simlock-owned.json`)),
        ).toEqual(JSON.parse(marker(instanceId)));
      } else {
        expect(rig.logs()).toEqual([refusal(reason)]);
        expect(rig.calls()).toEqual([["xcrun", "simctl", "list", "-j", "runtimes"]]);
      }
    }
  });

  it("stops within 20 s: polling ends, the throwaway is deleted and nothing is logged as a warning", async () => {
    const list = simctl(["list", "-j", "runtimes"], runtimes);
    const hangs = (step: ScriptedProcessExpectation) => ({ hangs: true, match: step.match });
    const deleteStep = simctl(["--set", privateSet, "delete", "all"]);
    const cases: readonly {
      readonly steps: readonly ScriptedProcessExpectation[];
      readonly reached: number;
      readonly calls: number;
    }[] = [
      { calls: 3, reached: 2, steps: [list, hangs(createStep()), deleteStep] },
      { calls: 4, reached: 3, steps: [list, createStep(), doctor(started), deleteStep] },
      { calls: 4, reached: 3, steps: [list, createStep(), hangs(doctor(cached)), deleteStep] },
    ];
    for (const { calls, reached, steps } of cases) {
      const rig = await arrange(steps);
      const running = promiseState(rig.prebuild.run());
      await rig.until(() => rig.calls().length >= reached, 1_000);
      const before = rig.clock.now();

      const stopped = promiseState(rig.prebuild.stop());
      await rig.until(() => stopped.state !== "pending", 20_000);

      expect(running.state).toBe("fulfilled");
      expect(rig.calls()).toHaveLength(calls);
      expect(rig.calls().at(-1)).toEqual(deleteAll);
      expect(rig.logs()).toEqual([]);
      expect(rig.clock.now() - before).toBeLessThan(1_000);
    }

    const finished = await arrange([list, createStep(), doctor(cached), deleteStep]);
    await finished.finish();
    await finished.prebuild.stop();
    expect(finished.calls()).toHaveLength(4);
    await finished.prebuild.run();
    expect(finished.calls()).toHaveLength(4);
  });

  it("settles stop at 20 s when the cleanup is still running, leaving the throwaway to the next start", async () => {
    const rig = await arrange([
      simctl(["list", "-j", "runtimes"], runtimes),
      createStep(),
      doctor(started),
      { hangs: true, match: simctl(["--set", privateSet, "delete", "all"]).match },
    ]);
    const running = promiseState(rig.prebuild.run());
    await rig.until(() => rig.calls().length >= 3, 1_000);
    const stoppedAt = rig.clock.now();
    const stopped = promiseState(rig.prebuild.stop());

    await rig.until(() => rig.calls().length >= 4, 1_000);
    await rig.until(() => rig.clock.now() >= stoppedAt + 19_000, 19_500);
    expect(stopped.state).toBe("pending");
    await rig.until(() => stopped.state !== "pending", 1_500);
    expect(rig.clock.now() - stoppedAt).toBeLessThanOrEqual(20_100);

    expect(stopped.state).toBe("fulfilled");
    expect(running.state).toBe("fulfilled");
    expect(rig.logs()).toEqual([]);
  });
});
