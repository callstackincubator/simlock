import { describe, expect, it } from "vitest";

import { DriverCrashError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import type { HostGpuCheckedDiagnostic } from "./host-gpu.js";
import type { LaunchBehaviour } from "../../test-emulator-host.js";
import type { AndroidDriverDiagnostic, AndroidEmulatorLaunchOptions } from "../../index.js";
import {
  androidFilesystem,
  avdDirectory,
  binaries,
  createDriver,
  EmulatorHost,
  legacyHash,
  memoryAndroidSourceDatabase,
  RecordingRunner,
} from "../../testing.js";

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

async function hostGpuWorld(emulation: Emulation = {}, bootTimeoutMs?: number) {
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
  const start = (
    ids: readonly string[],
    emulator: Emulation = emulation,
    listed: readonly string[] = ["avd"],
  ) =>
    createDriver(
      filesystem,
      runner,
      {
        clock,
        ...(bootTimeoutMs === undefined ? {} : { bootTimeoutMs }),
        database,
        emulator: { ...hostIfUsable, ...emulator },
        ids,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      },
      { listed },
    );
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
  const versionReads = () =>
    runner.calls.filter((call) => call.command === binaries.emulator && call.args[0] === "-version")
      .length;
  const checks = () =>
    diagnostics.filter(
      (diagnostic): diagnostic is HostGpuCheckedDiagnostic =>
        diagnostic.kind === "host-gpu-checked",
    );
  return {
    checks,
    clock,
    database,
    driver,
    filesystem,
    host,
    launches,
    seedMakes,
    seedRows,
    specOf,
    start,
    versionReads,
  };
}

/** why: the `-gpu` mode of a launch, or `undefined` when it passes none. */
const gpuOf = (args: readonly string[]): string | undefined =>
  args.includes("-gpu") ? args[args.indexOf("-gpu") + 1] : undefined;

const trialLog = (...lines: string[]) => `${lines.join("\n")}\n`;

const emulatorVersion = "Android emulator version 36.1.9";
const translator = (adapter: string) =>
  `Graphics Adapter Android Emulator OpenGL ES Translator (${adapter})`;
const hostMode = "emuglConfig_init: vulkan_mode_selected:host gles_mode_selected:host";
const softwareAdapter =
  "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver-5.0.0)";
/** why: what emulator 37.2.13 printed with the GPU blocked: the mode line still says `host`, the adapter is the software renderer. */
const softwareLog = trialLog(hostMode, translator("Apple Software Renderer"));
const hint = "If the host GPU is the cause, set android.emulator.gpu to auto.";

/** why: the error a caller of `provision` sees, `undefined` when it was granted. */
const outcome = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return undefined;
  } catch (error: unknown) {
    return error;
  }
};

describe("a worker on host-if-usable with no answer", () => {
  const plainVersion = "Android emulator version 36.1.9";

  it("makes a seed on a host whose GPU works; the trial boot is the seed's first boot, no boot is added, the answer is recorded and logged", async () => {
    for (const { detail, log, version } of [
      { detail: "Apple M3 Pro", log: appleLog, version: plainVersion },
      // why: I3: the mode line is not read, so a log that says another mode with a GPU adapter is usable.
      {
        detail: "Apple M3 Pro",
        log: trialLog(
          "emuglConfig_init: vulkan_mode_selected:lavapipe gles_mode_selected:swangle",
          translator("Apple M3 Pro"),
        ),
        version: plainVersion,
      },
      // why: I3: the first adapter line decides and later ones are not read.
      {
        detail: "Apple M2",
        log: trialLog(hostMode, translator("Apple M2"), translator("Apple Software Renderer")),
        version: plainVersion,
      },
      {
        detail: "Apple M3 Pro",
        log: trialLog(
          hostMode,
          "Graphics Adapter Vendor Google (Software)",
          translator("Apple M3 Pro"),
        ),
        version: plainVersion,
      },
      // why: S2: a rebuild of one emulator version keeps its answer, so the key stops before ` (build_id`.
      {
        detail: "Apple M3 Pro",
        log: appleLog,
        version: `${plainVersion} (build_id 13823996) (CL:N/A)\nsecond line`,
      },
    ]) {
      const world = await hostGpuWorld();
      world.host.version = version;
      world.host.launchBehaviour = () => ({ log });

      await world.driver.makeReady(await world.driver.provision(await world.specOf("34")));

      expect(world.launches().map(gpuOf)).toEqual(["host", "host", "host"]);
      expect(world.launches().flat()).not.toContain("host-if-usable");
      expect(world.seedMakes()).toBe(1);
      expect(world.checks()).toEqual([
        {
          detail,
          emulatorVersion: plainVersion,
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

  it("records the answer when the log names the adapter while the boot still runs, and not before its line is whole", async () => {
    const world = await hostGpuWorld();
    let finishLine!: () => void;
    const lineWritten = new Promise<void>((resolve) => {
      finishLine = resolve;
    });
    world.host.launchBehaviour = () => ({
      ends: "hangs",
      later: { text: " Pro)\n", when: lineWritten },
      log: `${hostMode}\n${translator("Apple M3").slice(0, -1)}`,
    });
    const controller = new AbortController();
    const making = outcome(
      world.driver.provision(await world.specOf("34"), { signal: controller.signal }),
    );
    await advanceUntil(world.clock, () => world.launches().length === 1, {
      stepMs: 250,
      withinMs: 10_000,
    });
    const launchedAt = world.clock.now();
    await advanceUntil(world.clock, () => world.clock.now() - launchedAt >= 2_000, {
      stepMs: 250,
      withinMs: 10_000,
    });

    expect(world.checks()).toEqual([]);

    finishLine();
    await advanceUntil(world.clock, () => world.checks().length === 1, {
      stepMs: 250,
      withinMs: 10_000,
    });

    expect(world.checks()).toEqual([
      { detail: "Apple M3 Pro", emulatorVersion, kind: "host-gpu-checked", usable: true },
    ]);
    expect(promiseState(making).state).toBe("pending");

    controller.abort(new Error("the caller gave up"));
    await making;
    expect(world.checks()).toHaveLength(1);
  });

  it("counts the adapter limit from the emulator's own start, not from the probe before it", async () => {
    const world = await hostGpuWorld();
    let release!: () => void;
    world.host.helpGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishLine!: () => void;
    const lineWritten = new Promise<void>((resolve) => {
      finishLine = resolve;
    });
    world.host.launchBehaviour = () => ({
      ends: "hangs",
      later: { text: `${translator("Apple M3 Pro")}\n`, when: lineWritten },
      log: `${hostMode}\n`,
    });
    const controller = new AbortController();
    const making = outcome(
      world.driver.provision(await world.specOf("34"), { signal: controller.signal }),
    );
    await advanceUntil(world.clock, () => world.clock.now() >= 30_000, {
      stepMs: 5_000,
      withinMs: 40_000,
    });
    release();
    await advanceUntil(world.clock, () => world.launches().length === 1, {
      stepMs: 250,
      withinMs: 10_000,
    });
    const launchedAt = world.clock.now();
    await advanceUntil(world.clock, () => world.clock.now() - launchedAt >= 2_000, {
      stepMs: 250,
      withinMs: 10_000,
    });
    finishLine();
    await advanceUntil(world.clock, () => world.checks().length === 1, {
      stepMs: 250,
      withinMs: 10_000,
    });

    expect(world.checks()).toEqual([
      { detail: "Apple M3 Pro", emulatorVersion, kind: "host-gpu-checked", usable: true },
    ]);

    controller.abort(new Error("the caller gave up"));
    await making;
  });
});

describe("a worker on host-if-usable with no answer, on a host whose GPU does not work", () => {
  const cases: readonly {
    readonly name: string;
    readonly trial: LaunchBehaviour;
    readonly reason: string;
    readonly output?: readonly string[];
    /** why: the worker's boot timeout, when the case runs under one below the adapter limit. */
    readonly bootTimeoutMs?: number;
    /** why: the fake time the trial may take: a software adapter ends it at its first read, a log with no adapter at the limit. */
    readonly stoppedBy?: number;
  }[] = [
    {
      name: "the first boot exits before an adapter line",
      output: ["emulator: starting", "last words"],
      reason:
        "the emulator exited (code 1) before it named a graphics adapter; its log ends: last words",
      trial: { ends: "exits", log: trialLog("emulator: starting", "last words") },
    },
    {
      name: "the first boot exits after a GPU error that says it failed to bind",
      output: ["emulator: starting", "Failed to bind buffer memory"],
      reason:
        "the emulator exited (code 1) before it named a graphics adapter; its log ends: Failed to bind buffer memory",
      trial: {
        ends: "exits",
        log: trialLog("emulator: starting", "Failed to bind buffer memory"),
      },
    },
    {
      // why: S2: the kept detail is cut at 300 characters, the cut of the logged one.
      name: "the first boot exits with a long last line",
      output: ["emulator: starting", "x".repeat(400)],
      reason: `${"the emulator exited (code 1) before it named a graphics adapter; its log ends: ".padEnd(300, "x")}`,
      trial: { ends: "exits", log: trialLog("emulator: starting", "x".repeat(400)) },
    },
    {
      name: "the first boot's emulator dies after its boot properties pass, with no adapter line",
      output: ["emulator: starting", "last words"],
      reason:
        "the emulator exited (code 0) before it named a graphics adapter; its log ends: last words",
      trial: { ends: "dies", log: trialLog("emulator: starting", "last words") },
    },
    ...[
      "Apple Software Renderer",
      softwareAdapter,
      "llvmpipe (LLVM 15.0.7, 256 bits)",
      "Microsoft Basic Render Driver",
    ].map((adapter) => ({
      // why: I3: the mode line says `host` in each, as 37.2.13 printed it with the GPU blocked, and the boot never gets ready: the emulator is stopped at its adapter line.
      name: `the log names the adapter ${adapter} and the boot never gets ready`,
      reason: `the emulator drew with ${adapter}`,
      stoppedBy: 5_000,
      trial: {
        ends: "hangs" as const,
        log: trialLog(hostMode, "Graphics Adapter Vendor Google (Software)", translator(adapter)),
      },
    })),
    {
      // why: ADR 0120 §5: the first boot ends the watch at the boot's own time limit, which a worker may set below the adapter limit; the refusal then names that limit.
      name: "the log names no adapter and the boot timeout is below the adapter limit",
      bootTimeoutMs: 10_000,
      output: [hostMode],
      reason: `the emulator's log named no graphics adapter within 10000 ms; its log ends: ${hostMode}`,
      stoppedBy: 11_000,
      trial: { ends: "hangs", log: trialLog(hostMode) },
    },
    {
      // why: the exit is seen beside the software adapter line; the refusal for the adapter is what the make acts on, never the exit.
      name: "the first boot names a software adapter and exits",
      reason: "the emulator drew with Apple Software Renderer",
      trial: { ends: "exits", log: softwareLog },
    },
    ...["N/A", ""].map((adapter) => ({
      name: `the adapter is ${adapter === "" ? "empty" : adapter}`,
      reason: "the emulator's log names no graphics adapter",
      stoppedBy: 5_000,
      trial: { ends: "hangs" as const, log: trialLog(hostMode, `Graphics Adapter ${adapter}`) },
    })),
    {
      name: "the log names no adapter within the limit, with the mode line saying host",
      output: [hostMode],
      reason: `the emulator's log named no graphics adapter within 30000 ms; its log ends: ${hostMode}`,
      stoppedBy: 31_000,
      trial: { ends: "hangs", log: trialLog(hostMode) },
    },
    {
      name: "the boot is ready and the log names no adapter",
      output: [hostMode],
      reason: `the emulator's log named no graphics adapter by the time its boot was ready; its log ends: ${hostMode}`,
      trial: { log: trialLog(hostMode) },
    },
  ];

  it("serves the lease from a seed made under auto and records not usable with its reason", async () => {
    for (const { bootTimeoutMs, name, output, reason, stoppedBy, trial } of cases) {
      const world = await hostGpuWorld({}, bootTimeoutMs);
      // why: only the trial boot is told to use the host GPU; the boots under `auto` all work.
      world.host.launchBehaviour = (args) => (gpuOf(args) === "host" ? trial : {});
      const made = (async () => {
        const device = await world.driver.provision(await world.specOf("34"));
        await world.driver.makeReady(device);
      })();

      await advanceUntil(world.clock, made, { stepMs: 1_000, withinMs: 600_000 });
      await made;

      const context = `case: ${name}`;
      expect(world.clock.now(), context).toBeLessThanOrEqual(stoppedBy ?? 0);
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

describe("two kinds whose trials finish at once", () => {
  it("keep the first answer row, and each trial is still logged", async () => {
    const world = await hostGpuWorld();
    let launched = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.host.launchBehaviour = () => ({
      ends: "hangs",
      later: { text: `${translator(`Apple M${String(++launched)}`)}\n`, when: gate },
    });
    const controller = new AbortController();
    const making = Promise.all([
      outcome(world.driver.provision(await world.specOf("34"), { signal: controller.signal })),
      outcome(world.driver.provision(await world.specOf("35"), { signal: controller.signal })),
    ]);
    await advanceUntil(world.clock, () => world.launches().length === 2, {
      stepMs: 250,
      withinMs: 10_000,
    });

    release();
    await advanceUntil(world.clock, () => world.checks().length === 2, {
      stepMs: 250,
      withinMs: 10_000,
    });
    controller.abort(new Error("the test is over"));
    await making;

    const [first, second] = world.checks();
    expect(first?.detail).not.toBe(second?.detail);
    expect(world.database.prepare("SELECT detail FROM android_host_gpu").all()).toEqual([
      { detail: first?.detail },
    ]);
  });
});

describe("a seed make on host-if-usable that fails for a reason that is not the host GPU", () => {
  it("records nothing and gives the caller that failure", async () => {
    const both = await hostGpuWorld();
    both.host.launchBehaviour = (args) => ({
      ends: "exits",
      log: trialLog(gpuOf(args) === "host" ? "host boot failed" : "auto boot failed"),
    });
    const bothFailed = await outcome(both.driver.provision(await both.specOf("34")));

    expect((bothFailed as Error).message).toContain("auto boot failed");
    expect((bothFailed as Error).message).not.toContain("host boot failed");
    expect((bothFailed as Error).message).not.toContain("android.emulator.gpu");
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
    expect((elsewhereFailed as Error).message).not.toContain("android.emulator.gpu");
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
  });

  it("gives the caller the boot's own error and the sentence naming android.emulator.gpu when a boot under the host GPU fails after its log named a GPU", async () => {
    const usable = {
      detail: "Apple M3 Pro",
      emulatorVersion,
      kind: "host-gpu-checked",
      usable: true,
    };

    // why: emulator 37.2.13 with a held console port: the log names the GPU, the guest boots, and Simlock cannot reach it on that port, so the boot never gets ready.
    const unreachable = await hostGpuWorld();
    unreachable.host.launchBehaviour = () => ({ ends: "hangs", log: appleLog });
    const unreachableMake = outcome(unreachable.driver.provision(await unreachable.specOf("34")));
    await advanceUntil(unreachable.clock, unreachableMake, { stepMs: 5_000, withinMs: 600_000 });
    const unreachableFailed = (await unreachableMake) as Error;

    expect(unreachableFailed.name).toBe("BootTimeoutError");
    expect(unreachableFailed.message).toContain("did not finish within 300000 ms");
    expect(unreachableFailed.message.endsWith(`\n${hint}`)).toBe(true);
    expect(unreachable.launches().map(gpuOf)).toEqual(["host"]);
    expect(unreachable.checks()).toEqual([usable]);
    expect(unreachable.seedRows()).toEqual([]);

    const exited = await hostGpuWorld();
    exited.host.launchBehaviour = () => ({ ends: "exits", log: appleLog });
    const exitedFailed = (await outcome(
      exited.driver.provision(await exited.specOf("34")),
    )) as Error;

    expect(exitedFailed).toBeInstanceOf(DriverCrashError);
    expect(exitedFailed.message).toContain("exited (code 1) before it booted");
    expect(exitedFailed.message.endsWith(`\n${hint}`)).toBe(true);
    expect(exited.launches().map(gpuOf)).toEqual(["host"]);
    expect(exited.checks()).toEqual([usable]);

    // why: a line the emulator wrote just before it exited, without its newline, counts once the emulator is gone.
    const lastWords = await hostGpuWorld();
    lastWords.host.launchBehaviour = () => ({
      ends: "exits",
      log: `${hostMode}\n${translator("Apple M3 Pro")}`,
    });
    const lastWordsFailed = (await outcome(
      lastWords.driver.provision(await lastWords.specOf("34")),
    )) as Error;

    expect(lastWordsFailed.message.endsWith(`\n${hint}`)).toBe(true);
    expect(lastWords.checks()).toEqual([usable]);

    const second = await hostGpuWorld();
    let launched = 0;
    second.host.launchBehaviour = () =>
      launched++ === 0 ? { log: appleLog } : { ends: "exits", log: trialLog("second boot failed") };
    const secondFailed = (await outcome(
      second.driver.provision(await second.specOf("34")),
    )) as Error;

    expect(secondFailed.message).toContain("second boot failed");
    expect(secondFailed.message.endsWith(`\n${hint}`)).toBe(true);
    expect(second.checks()).toEqual([usable]);
    second.host.launchBehaviour = () => ({});
    await second.driver.provision(await second.specOf("34"));
    expect(second.launches().slice(2).map(gpuOf)).toEqual(["host", "host"]);
    expect(second.checks()).toEqual([usable]);

    // why: a later make that uses the kept answer fails the same way; an operator's own `host` gets no such sentence.
    second.host.launchBehaviour = () => ({ ends: "exits", log: trialLog("later boot failed") });
    const laterFailed = (await outcome(
      second.driver.provision(await second.specOf("35")),
    )) as Error;

    expect(laterFailed.message).toContain("later boot failed");
    expect(laterFailed.message.endsWith(`\n${hint}`)).toBe(true);
    const own = await hostGpuWorld({ gpu: "host" });
    own.host.launchBehaviour = () => ({ ends: "exits", log: trialLog("own boot failed") });
    const ownFailed = (await outcome(own.driver.provision(await own.specOf("34")))) as Error;

    expect(ownFailed.message).toContain("own boot failed");
    expect(ownFailed.message).not.toContain("android.emulator.gpu");
    expect(own.checks()).toEqual([]);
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

    expect(await makeUnder({ headless: false })).toEqual({ checks: 3, gpus: ["host", "host"] });
    expect(await makeUnder({ gpu: "auto" })).toEqual({ checks: 3, gpus: [undefined, undefined] });
    expect(await makeUnder({ gpu: "host" })).toEqual({ checks: 3, gpus: ["host", "host"] });
  });

  it("keeps the answer under the version the trial began with when the emulator is upgraded while the trial runs", async () => {
    const world = await hostGpuWorld();
    const upgrades: Promise<void>[] = [];
    world.host.launchBehaviour = () => {
      world.host.version = "Android emulator version 36.5.11.0";
      upgrades.push(world.filesystem.writeFileAtomic(binaries.emulator, "an upgraded launcher"));
      return { log: appleLog };
    };

    await world.driver.provision(await world.specOf("34"));
    await Promise.all(upgrades);

    expect(world.checks().map(({ emulatorVersion }) => emulatorVersion)).toEqual([
      "Android emulator version 36.1.9",
    ]);
  });
});

describe("a worker on host-if-usable with no answer lists its seeds and baselines", () => {
  const unset = { gpu: "host-if-usable", headless: false };
  const changed = "android.emulator launch settings changed";
  /** why: what `savedKindOf` reads from a copy's `config.ini` to name the device a baseline is saved from. */
  const savedIdentity =
    "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\n";

  /** why: a world whose seed and copy were made under `made`, the graphics of its time, and whose daemon then restarted under the configured ones. */
  async function madeUnder(made: Emulation) {
    const world = await hostGpuWorld(made);
    world.host.launchBehaviour = () => ({ log: appleLog });
    const copy = await world.driver.provision(await world.specOf("34"));
    const config = (folder: string) => `${avdDirectory}/${folder}/simlock.avd/config.ini`;
    const appendTo = async (path: string, text: string) =>
      await world.filesystem.writeFileAtomic(path, (await world.filesystem.readFile(path)) + text);
    await appendTo(config(copy.deviceId), savedIdentity);
    const sourceOf = (kind: "seed" | "baseline") =>
      String(
        world.database
          .prepare("SELECT source_id FROM android_source_data WHERE kind = ?")
          .get(kind)?.["source_id"],
      );
    const withoutRecord = async (path: string, text: string) => {
      await world.filesystem.writeFileAtomic(path, text);
    };
    /** why: an older version stored no record, and a hash that names the graphics only when they were not the defaults of its time. */
    const olderHash = async (kind: "seed" | "baseline", graphicsInputs: readonly string[]) => {
      const row = world.database
        .prepare("SELECT image_identity, emulator_version FROM android_source_data WHERE kind = ?")
        .get(kind) as { image_identity: string; emulator_version: string };
      const source = sourceOf(kind);
      const folder = `sources/${source}`;
      const parts =
        kind === "seed"
          ? ["hw.ramSize=2048", ...graphicsInputs, "wifi=-feature -WiFiPacketStream"]
          : [
              `hw.device.name=pixel_5\nhw.ramSize=2048\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/`,
              ...graphicsInputs,
            ];
      await withoutRecord(
        config(folder),
        kind === "seed" ? "hw.ramSize=2048\n" : `${savedIdentity}hw.ramSize=2048\n`,
      );
      world.database
        .prepare("UPDATE android_source_data SET config_hash = ? WHERE kind = ?")
        .run(legacyHash([row.image_identity, row.emulator_version, ...parts]), kind);
    };
    return { appendTo, config, copy, olderHash, sourceOf, withoutRecord, world };
  }
  let restarts = 0;
  const restart = async (
    world: Awaited<ReturnType<typeof hostGpuWorld>>,
    emulation: Emulation,
    listed?: readonly string[],
  ) => {
    const tag = String(++restarts);
    return await world.start([`r${tag}a`, `r${tag}b`, `r${tag}c`], emulation, listed);
  };
  const flagsOfLaunch = (args: readonly string[]) =>
    args.filter((arg) => arg === "-no-window" || arg === "-gpu");

  it("lists each seed stale and each baseline as it was saved, and saves a baseline with the graphics of its copy", async () => {
    const seeded = await madeUnder({ gpu: "auto", headless: false });
    await seeded.olderHash("seed", []);
    const afterSeed = await restart(seeded.world, unset);
    expect((await afterSeed.listSources()).map(({ staleReason }) => staleReason)).toEqual([
      changed,
    ]);
    const launchesBefore = seeded.world.launches().length;
    await afterSeed.provision(await seeded.world.specOf("34"));
    expect(seeded.world.launches().slice(launchesBefore).map(gpuOf)).toEqual(["host", "host"]);

    // why: ADR 0102 §4: a drained backend with no emulator program lists its sources unjudged, whichever graphics are wanted.
    const unjudged = await madeUnder({ gpu: "auto", headless: false });
    await unjudged.world.filesystem.rm(binaries.emulator);
    const afterUnjudged = await restart(unjudged.world, unset, []);
    expect((await afterUnjudged.listSources()).map(({ staleReason }) => staleReason)).toEqual([
      undefined,
    ]);

    const baselined = await madeUnder({ gpu: "auto", headless: false });
    const ready = await baselined.world.driver.makeReady(baselined.copy);
    await baselined.world.driver.saveSource({ ...ready, physical: false as const });
    await baselined.olderHash("baseline", []);
    const afterBaseline = await restart(baselined.world, unset);
    const listed = await afterBaseline.listSources();
    expect(listed.find(({ kind }) => kind === "baseline")?.staleReason).toBeUndefined();
    const before = baselined.world.launches().length;
    const baselineCopy = await afterBaseline.provision(await baselined.world.specOf("34"), {
      source: baselined.sourceOf("baseline"),
    });
    await afterBaseline.makeReady(baselineCopy);
    expect(baselined.world.launches().slice(before).map(flagsOfLaunch)).toEqual([[]]);

    const named = await madeUnder({ gpu: "auto", headless: false });
    const namedReady = await named.world.driver.makeReady(named.copy);
    await named.world.driver.saveSource({ ...namedReady, physical: false as const });
    await named.olderHash("baseline", ["headless=true", "gpu=host"]);
    const afterNamed = await restart(named.world, unset);
    const namedCopy = await afterNamed.provision(await named.world.specOf("34"), {
      source: named.sourceOf("baseline"),
    });
    await named.appendTo(named.config(namedCopy.deviceId), savedIdentity);
    const namedCopyReady = await afterNamed.makeReady(namedCopy);
    expect(
      named.world
        .launches()
        .at(-1)
        ?.filter((arg) => arg !== "-snapshot"),
    ).toContain("-no-window");
    await afterNamed.saveSource({ ...namedCopyReady, physical: false as const });
    const saved = String(
      named.world.database
        .prepare(
          "SELECT source_id FROM android_source_data WHERE kind = 'baseline' ORDER BY created_at DESC, source_id DESC",
        )
        .get()?.["source_id"],
    );
    const record = await named.world.filesystem.readFile(named.config(`sources/${saved}`));
    expect(record).toContain("simlock.headless=true");
    expect(record).toContain("simlock.gpu=host");

    const recorded = await madeUnder({ gpu: "auto", headless: false });
    const afterRecorded = await restart(recorded.world, { gpu: "host-if-usable", headless: true });
    const recordedReady = await afterRecorded.makeReady(recorded.copy);
    await afterRecorded.saveSource({ ...recordedReady, physical: false as const });
    const recordedSaved = recorded.sourceOf("baseline");
    const recordedRecord = await recorded.world.filesystem.readFile(
      recorded.config(`sources/${recordedSaved}`),
    );
    expect(recordedRecord).toContain("simlock.headless=false");
    expect(recordedRecord).toContain("simlock.gpu=auto");
    const afterSave = await restart(recorded.world, { gpu: "host-if-usable", headless: true });
    expect(
      (await afterSave.listSources()).find(({ kind }) => kind === "baseline")?.staleReason,
    ).toBeUndefined();

    const bare = await madeUnder({ gpu: "auto", headless: false });
    await bare.withoutRecord(bare.config(bare.copy.deviceId), `hw.ramSize=2048\n${savedIdentity}`);
    const afterBare = await restart(bare.world, { gpu: "host-if-usable", headless: true });
    const bareBefore = bare.world.launches().length;
    const bareReady = await afterBare.makeReady(bare.copy);
    expect(bare.world.launches().slice(bareBefore).map(flagsOfLaunch)).toEqual([["-no-window"]]);
    await afterBare.saveSource({ ...bareReady, physical: false as const });
    const bareSaved = String(
      bare.world.database
        .prepare("SELECT source_id FROM android_source_data WHERE kind = 'baseline'")
        .get()?.["source_id"],
    );
    const bareRecord = await bare.world.filesystem.readFile(bare.config(`sources/${bareSaved}`));
    expect(bareRecord).toContain("simlock.headless=true");
    expect(bareRecord).toContain("simlock.gpu=auto");
  });
});

describe("simlock doctor on a worker with a host GPU answer", () => {
  const advisoryCode = "host-gpu-not-usable";
  const message =
    "Android emulators on this worker draw on the CPU, because the host GPU check failed with Android emulator version 36.1.9: the emulator drew with Apple Software Renderer. An emulator whose screen changes can use several CPU cores. Set android.emulator.gpu to host to use the GPU anyway, or to auto to stop this warning.";

  it("warns of a not usable answer for the current emulator version and headless value, and only then", async () => {
    const world = await hostGpuWorld();
    const hostAdvisories = async (driver: Awaited<ReturnType<typeof world.start>>) =>
      (await driver.advisories()).filter(({ code }) => code === advisoryCode);
    let ids = 0;
    const reopened = (emulator: Emulation = {}) => world.start([`d${String(++ids)}`], emulator);

    expect(await hostAdvisories(await reopened())).toEqual([]);

    world.host.launchBehaviour = () => ({ log: softwareLog });
    await world.driver.provision(await world.specOf("34"));

    expect(await hostAdvisories(await reopened())).toEqual([{ code: advisoryCode, message }]);
    expect(await hostAdvisories(await reopened({ headless: false }))).toEqual([]);
    expect(await hostAdvisories(await reopened({ gpu: "auto" }))).toEqual([]);
    expect(await hostAdvisories(await reopened({ gpu: "host" }))).toEqual([]);
    world.host.version = "Android emulator version 36.5.11.0";
    expect(await hostAdvisories(await reopened())).toEqual([]);
    world.host.launchBehaviour = () => ({ log: appleLog });
    await (await reopened()).provision(await world.specOf("34"));
    expect(await hostAdvisories(await reopened())).toEqual([]);

    const unreadable = await hostGpuWorld();
    unreadable.host.launchBehaviour = () => ({ log: softwareLog });
    await unreadable.driver.provision(await unreadable.specOf("34"));
    unreadable.host.versionError = "emulator: crashed";

    expect(await (await unreadable.start(["u1"], {})).advisories()).not.toContainEqual(
      expect.objectContaining({ code: advisoryCode }),
    );

    const usable = await hostGpuWorld();
    usable.host.launchBehaviour = () => ({ log: appleLog });
    await usable.driver.provision(await usable.specOf("34"));
    const readsBefore = usable.versionReads();
    const again = await usable.start(["u2"], {});

    expect((await again.advisories()).filter(({ code }) => code === advisoryCode)).toEqual([]);
    expect(usable.versionReads()).toBe(readsBefore);
  });

  // why: #2585: the kept reason ends with the last line of the emulator's log; both lines are ones emulator 37.2.13 wrote to an `emulator.log` on a worker.
  it.each([
    [
      "ends with a period",
      "USER_INFO    | Snapshots have been disabled by the user, save request is ignored.",
      "its log ends: USER_INFO    | Snapshots have been disabled by the user, save request is ignored. An emulator",
    ],
    [
      "ends with no stop",
      "ERROR        | Failed to restore previous context: 12297",
      "its log ends: ERROR        | Failed to restore previous context: 12297. An emulator",
    ],
  ])(
    "puts exactly one period between the reason and the advice when the log line the reason quotes %s",
    async (_case, lastLine, join) => {
      const world = await hostGpuWorld();
      world.host.launchBehaviour = (args) =>
        gpuOf(args) === "host"
          ? { ends: "exits", log: trialLog("emulator: starting", lastLine) }
          : {};
      const made = world.driver.provision(await world.specOf("34"));
      await advanceUntil(world.clock, made, { stepMs: 1_000, withinMs: 600_000 });
      await made;

      const reopened = await world.start(["after"], {});

      expect((await reopened.advisories()).filter(({ code }) => code === advisoryCode)).toEqual([
        {
          code: advisoryCode,
          message: `Android emulators on this worker draw on the CPU, because the host GPU check failed with Android emulator version 36.1.9: the emulator exited (code 1) before it named a graphics adapter; ${join} whose screen changes can use several CPU cores. Set android.emulator.gpu to host to use the GPU anyway, or to auto to stop this warning.`,
        },
      ]);
    },
  );
});
