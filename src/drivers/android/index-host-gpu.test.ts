import { describe, expect, it } from "vitest";

import { DriverCrashError } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import type { HostGpuCheckedDiagnostic } from "./host-gpu.js";
import type { LaunchBehaviour } from "./test-emulator-host.js";
import type { AndroidDriverDiagnostic, AndroidEmulatorLaunchOptions } from "./index.js";
import {
  androidFilesystem,
  avdDirectory,
  binaries,
  createDriver,
  EmulatorHost,
  memoryAndroidSourceDatabase,
  RecordingRunner,
} from "./testing.js";

const sources = `${avdDirectory}/sources`;

const hostIfUsable: AndroidEmulatorLaunchOptions = {
  audio: true,
  bootAnimation: true,
  gpu: "host-if-usable",
  headless: true,
};

/** why: what emulator 36.5.11 printed on an M3 Pro for `-gpu host`, the lines the trial reads (ADR 0120 §5). */
const appleLog = [
  "emuglConfig_init: vulkan_mode_selected:host gles_mode_selected:host",
  "Graphics Adapter Vendor Google (Apple)",
  "Graphics Adapter Android Emulator OpenGL ES Translator (Apple M3 Pro)",
  "",
].join("\n");

type Emulation = Partial<AndroidEmulatorLaunchOptions>;

async function hostGpuWorld(emulation: Emulation = {}) {
  const filesystem = await androidFilesystem({
    images: [
      ["34", "google_apis", "arm64-v8a"],
      ["35", "google_apis", "arm64-v8a"],
    ],
  });
  const host = new EmulatorHost(filesystem);
  const runner = new RecordingRunner(host.runner());
  const database = await memoryAndroidSourceDatabase();
  const diagnostics: AndroidDriverDiagnostic[] = [];
  /** why: a driver over the host, the files and the database that outlive it: a second one is the daemon after a restart. */
  const clock = new FakeClock();
  const start = (ids: readonly string[], emulator: Emulation = emulation) =>
    createDriver(filesystem, runner, {
      clock,
      database,
      emulator: { ...hostIfUsable, ...emulator },
      ids,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
  const driver = await start(["one", "two", "three", "four"]);
  const seedRows = () =>
    database
      .prepare("SELECT source_id, state FROM android_source_data ORDER BY source_id")
      .all()
      .map((row) => `${String(row["source_id"])} ${String(row["state"])}`);
  const specOf = (api: string) =>
    driver.resolveSpec({ model: "Pixel 5", osVersion: api, platform: "android" });
  /** why: the arguments of every emulator start, in order. */
  const launches = () =>
    runner.calls
      .filter((call) => call.command === binaries.emulator && call.args.includes("-avd"))
      .map((call) => call.args);
  const seedMakes = () =>
    runner.calls.filter((call) => call.command === binaries.avdmanager && call.args[0] === "create")
      .length;
  const checks = () =>
    diagnostics.filter(
      (diagnostic): diagnostic is HostGpuCheckedDiagnostic =>
        diagnostic.kind === "host-gpu-checked",
    );
  return { checks, clock, driver, filesystem, host, launches, seedMakes, seedRows, specOf, start };
}

/** why: the `-gpu` mode of a launch, or `undefined` when it passes none. */
const gpuOf = (args: readonly string[]): string | undefined =>
  args.includes("-gpu") ? args[args.indexOf("-gpu") + 1] : undefined;

describe("a worker on host-if-usable with no answer", () => {
  it("makes a seed on a host whose GPU works; the trial boot is the seed's first boot, no boot is added, the answer is recorded and logged", async () => {
    const hostLog = "emuglConfig_init: vulkan_mode_selected:host gles_mode_selected:host\n";
    for (const { detail, log } of [
      { detail: "Apple M3 Pro", log: appleLog },
      { detail: "host", log: hostLog },
    ]) {
      const world = await hostGpuWorld();
      world.host.launchBehaviour = () => ({ log });

      await world.driver.makeReady(await world.driver.provision(await world.specOf("34")));

      expect(world.launches().map(gpuOf)).toEqual(["host", "host", "host"]);
      expect(world.launches().flat()).not.toContain("host-if-usable");
      expect(world.seedMakes()).toBe(1);
      expect(world.checks()).toEqual([
        {
          detail,
          emulatorVersion: "Android emulator version 36.1.9",
          kind: "host-gpu-checked",
          usable: true,
        },
      ]);

      await world.driver.provision(await world.specOf("35"));
      const restarted = await world.start(["five", "six", "seven"]);
      await restarted.makeReady(await restarted.provision(await world.specOf("34")));

      expect(world.launches().slice(3).map(gpuOf)).toEqual(["host", "host", "host"]);
      expect(world.seedMakes()).toBe(2);
      expect(world.checks()).toHaveLength(1);
    }
  });
});

const emulatorVersion = "Android emulator version 36.1.9";
const trialLog = (...lines: string[]) => `${lines.join("\n")}\n`;
const softwareAdapter =
  "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver-5.0.0)";

describe("a worker on host-if-usable with no answer, on a host whose GPU does not work", () => {
  const cases: readonly {
    readonly name: string;
    readonly trial: LaunchBehaviour;
    readonly reason: string;
    readonly output?: readonly string[];
  }[] = [
    {
      name: "the first boot exits",
      output: ["emulator: starting", "last words"],
      reason: "the emulator exited (code 1) before it booted; its log ends: last words",
      trial: { ends: "exits", log: trialLog("emulator: starting", "last words") },
    },
    {
      name: "the first boot times out",
      output: ["emulator: starting", "last words"],
      reason: "the first boot did not finish within 300000 ms; its log ends: last words",
      trial: { ends: "hangs", log: trialLog("emulator: starting", "last words") },
    },
    {
      name: "the log names swangle",
      reason: "the emulator chose swangle",
      trial: { log: trialLog("vulkan_mode_selected:lavapipe gles_mode_selected:swangle") },
    },
    {
      name: "the log names swangle and a software adapter",
      reason: "the emulator chose swangle",
      trial: {
        log: trialLog(
          "vulkan_mode_selected:lavapipe gles_mode_selected:swangle",
          `Graphics Adapter Android Emulator OpenGL ES Translator (${softwareAdapter})`,
        ),
      },
    },
    ...[softwareAdapter, "llvmpipe (LLVM 15.0.7, 256 bits)", "Microsoft Basic Render Driver"].map(
      (adapter) => ({
        name: `the host is selected with the adapter ${adapter}`,
        reason: `the emulator drew with ${adapter}`,
        trial: {
          log: trialLog(
            "vulkan_mode_selected:host gles_mode_selected:host",
            "Graphics Adapter Vendor Google (Software)",
            `Graphics Adapter Android Emulator OpenGL ES Translator (${adapter})`,
          ),
        },
      }),
    ),
    {
      name: "the log names no renderer",
      reason: "the emulator's log names no renderer",
      trial: { log: trialLog("INFO | starting") },
    },
  ];

  it("serves the lease from a seed made under auto and records not usable with its reason", async () => {
    for (const { name, output, reason, trial } of cases) {
      const world = await hostGpuWorld();
      // why: only the trial boot is told to use the host GPU; the boots under `auto` all work.
      world.host.launchBehaviour = (args) => (gpuOf(args) === "host" ? trial : {});
      const made = (async () => {
        const device = await world.driver.provision(await world.specOf("34"));
        await world.driver.makeReady(device);
      })();

      await advanceUntil(world.clock, made, { stepMs: 5_000, withinMs: 600_000 });
      await made;

      const context = `case: ${name}`;
      expect(world.launches().map(gpuOf), context).toEqual([
        "host",
        undefined,
        undefined,
        undefined,
      ]);
      expect(world.launches().flat(), context).not.toContain("host-if-usable");
      expect(world.seedRows(), context).toEqual(["seed_three ready"]);
      expect(await world.filesystem.exists(`${sources}/seed_two`), context).toBe(false);
      expect(world.checks(), context).toEqual([
        {
          detail: reason,
          emulatorVersion,
          kind: "host-gpu-checked",
          usable: false,
          ...(output === undefined ? {} : { output }),
        },
      ]);

      await world.driver.provision(await world.specOf("35"));

      expect(world.launches().slice(4).map(gpuOf), context).toEqual([undefined, undefined]);
      expect(world.checks(), context).toHaveLength(1);
    }
  });
});

describe("a seed make on host-if-usable that fails for a reason that is not the host GPU", () => {
  /** why: the error a caller of `provision` sees, `undefined` when it was granted. */
  const outcome = async (promise: Promise<unknown>): Promise<unknown> => {
    try {
      await promise;
      return undefined;
    } catch (error: unknown) {
      return error;
    }
  };

  it("records nothing and gives the caller that failure", async () => {
    const both = await hostGpuWorld();
    both.host.launchBehaviour = (args) => ({
      ends: "exits",
      log: trialLog(gpuOf(args) === "host" ? "host boot failed" : "auto boot failed"),
    });
    const bothFailed = await outcome(both.driver.provision(await both.specOf("34")));

    expect((bothFailed as Error).message).toContain("auto boot failed");
    expect((bothFailed as Error).message).not.toContain("host boot failed");
    expect(both.launches().map(gpuOf)).toEqual(["host", undefined]);
    expect(both.checks()).toEqual([]);
    expect(both.seedRows()).toEqual([]);
    both.host.launchBehaviour = () => ({ log: appleLog });
    await both.driver.provision(await both.specOf("34"));
    expect(both.launches().slice(2).map(gpuOf)).toEqual(["host", "host"]);

    const elsewhere = await hostGpuWorld();
    elsewhere.host.avdPathAnswer = `${avdDirectory}/other/simlock.avd`;
    const elsewhereFailed = await outcome(elsewhere.driver.provision(await elsewhere.specOf("34")));

    expect(elsewhereFailed).toBeInstanceOf(DriverCrashError);
    expect(elsewhere.launches().map(gpuOf)).toEqual(["host"]);
    expect(elsewhere.checks()).toEqual([]);
    expect(elsewhere.seedRows()).toEqual([]);

    const creating = await hostGpuWorld();
    creating.host.avdmanagerCreateError = "avdmanager: no space left on device";
    const creatingFailed = await outcome(creating.driver.provision(await creating.specOf("34")));

    expect((creatingFailed as Error).message).toContain("no space left on device");
    expect(creating.seedMakes()).toBe(1);
    expect(creating.launches()).toEqual([]);
    expect(creating.checks()).toEqual([]);

    const aborting = await hostGpuWorld();
    aborting.host.launchBehaviour = () => ({ ends: "hangs" });
    const controller = new AbortController();
    const aborted = outcome(
      aborting.driver.provision(await aborting.specOf("34"), { signal: controller.signal }),
    );
    await advanceUntil(aborting.clock, () => aborting.launches().length === 1, {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    controller.abort(new Error("the caller gave up"));

    expect(((await aborted) as Error).message).toBe("the caller gave up");
    expect(aborting.seedMakes()).toBe(1);
    expect(aborting.launches().map(gpuOf)).toEqual(["host"]);
    expect(aborting.checks()).toEqual([]);

    const later = await hostGpuWorld();
    let launched = 0;
    later.host.launchBehaviour = () =>
      launched++ === 0 ? { log: appleLog } : { ends: "exits", log: trialLog("second boot failed") };
    const laterFailed = await outcome(later.driver.provision(await later.specOf("34")));

    expect((laterFailed as Error).message).toContain("second boot failed");
    expect(later.checks()).toHaveLength(1);
    later.host.launchBehaviour = () => ({});
    await later.driver.provision(await later.specOf("34"));
    expect(later.launches().slice(2).map(gpuOf)).toEqual(["host", "host"]);
    expect(later.checks()).toHaveLength(1);
  });
});

describe("a worker on host-if-usable whose answer was found under another emulator version or headless value", () => {
  it("checks again at the next seed make, and keeps the answer for what it was found under", async () => {
    const world = await hostGpuWorld();
    world.host.launchBehaviour = () => ({ log: appleLog });
    let driverNumber = 0;
    /** why: a driver started with these settings, over the same files and database, makes the seed of the kind: the gpu modes of the boots it added, and the checks so far. */
    const makeUnder = async (emulator: Emulation, version = "Android emulator version 36.1.9") => {
      world.host.version = version;
      const before = world.launches().length;
      const driver = await world.start([`a${String(++driverNumber)}`, `b${String(driverNumber)}`], {
        ...emulator,
      });
      await driver.provision(
        await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" }),
      );
      return { gpus: world.launches().slice(before).map(gpuOf), checks: world.checks().length };
    };

    expect(await makeUnder({})).toEqual({ checks: 1, gpus: ["host", "host"] });
    expect(await makeUnder({}, "Android emulator version 36.5.11.0")).toEqual({
      checks: 2,
      gpus: ["host", "host"],
    });
    expect(await makeUnder({})).toEqual({ checks: 2, gpus: ["host", "host"] });
    expect(await makeUnder({ headless: false })).toEqual({ checks: 3, gpus: ["host", "host"] });
    expect(await makeUnder({})).toEqual({ checks: 3, gpus: ["host", "host"] });
    expect(world.checks().map(({ emulatorVersion }) => emulatorVersion)).toEqual([
      "Android emulator version 36.1.9",
      "Android emulator version 36.5.11.0",
      "Android emulator version 36.1.9",
    ]);

    expect(await makeUnder({ gpu: "auto" })).toEqual({ checks: 3, gpus: [undefined, undefined] });
    expect(await makeUnder({ gpu: "host" })).toEqual({ checks: 3, gpus: ["host", "host"] });
  });
});
