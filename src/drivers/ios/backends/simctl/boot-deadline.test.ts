import { iosDriverOver } from "../../test-driver.js";
import { describe, expect, it } from "vitest";

import { BootTimeoutError, DriverCrashError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { promiseState } from "../../../../test-support/promise-state.js";

import { memorySourceDatabase } from "../../testing.js";
import {
  exceptAllBut,
  deviceRoot,
  driverData,
  flushMicrotasks221,
  instanceId,
  overridesRoot,
  plantManagedDevice,
  prepareSlim,
  settledValue,
  simctl,
  simctlArgs,
  waitForCalls,
} from "../../test-slim.js";

const slim18_5 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };
const prepareFull = { mode: "full", purpose: "prepare" } as const;

// why: #1560 — ios.full/slim.bootTimeoutMs is one deadline from before `simctl boot`; index.test.ts is at its size limit.
describe("iOS simulators boot deadline", () => {
  const bootBudgets = [
    {
      budgetMs: 400_000,
      config: { full: { bootTimeoutMs: 400_000 } },
      data: driverData,
      key: "ios.full.bootTimeoutMs",
      options: prepareFull,
    },
    {
      budgetMs: 250_000,
      config: { slim: { bootTimeoutMs: 250_000, except: exceptAllBut("widgets") } },
      data: slim18_5,
      key: "ios.slim.bootTimeoutMs",
      options: prepareSlim,
    },
  ] as const;

  async function bootBudgetDriver(
    runner: ProcessRunner,
    clock: FakeClock,
    config: NonNullable<Parameters<typeof iosDriverOver>[0]["config"]>,
  ) {
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    return await iosDriverOver({
      database: await memorySourceDatabase(),
      driverConfig: { deviceRoot },
      instanceId,
      simlockHome: "/home/.simlock",
      clock,
      filesystem,
      idGenerator: { generate: () => "device-1" },
      launchdOverridesRoot: overridesRoot,
      processRunner: runner,
      config,
    });
  }

  it.each(bootBudgets)(
    "a simctl boot that hangs waits the whole $key, not a fixed 30 s, then fails with BootTimeoutError (#1560)",
    async ({ budgetMs, config, data, options }) => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: { command: "xcrun", args: simctlArgs("rename", data.udid, driverData.name) } },
        { hangs: true, match: { command: "xcrun", args: simctlArgs("boot", data.udid) } },
      ]);
      const driver = await bootBudgetDriver(runner, clock, config);

      const ready = driver.makeReady(
        { address: data.udid, deviceId: data.udid, driverData: data },
        options,
      );
      void ready.catch(() => undefined);
      await waitForCalls(runner, 2);
      const readyState = promiseState(ready);

      clock.advance(budgetMs - 1);
      await flushMicrotasks221();
      expect(readyState.state).toBe("pending");

      clock.advance(1);
      expect(await settledValue(ready)).toBeInstanceOf(BootTimeoutError);
    },
  );

  it.each(bootBudgets)(
    "a 100 s simctl boot is spent from $key: bootstatus gets only the rest, and the boot fails when the whole budget is gone (#1560)",
    async ({ budgetMs, config, data, options }) => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: { command: "xcrun", args: simctlArgs("rename", data.udid, driverData.name) } },
        {
          match: { command: "xcrun", args: simctlArgs("boot", data.udid) },
          onSpawn: () => clock.advance(100_000),
        },
        {
          hangs: true,
          match: { command: "xcrun", args: simctlArgs("bootstatus", data.udid, "-b") },
        },
        { match: { command: "xcrun", args: simctlArgs("shutdown", data.udid) } },
      ]);
      const driver = await bootBudgetDriver(runner, clock, config);

      const ready = driver.makeReady(
        { address: data.udid, deviceId: data.udid, driverData: data },
        options,
      );
      void ready.catch(() => undefined);
      await waitForCalls(runner, 3);
      const readyState = promiseState(ready);

      clock.advance(budgetMs - 100_000 - 1);
      await flushMicrotasks221();
      expect(readyState.state).toBe("pending");

      clock.advance(1);
      expect(await settledValue(ready)).toBeInstanceOf(BootTimeoutError);
      expect(runner.calls.map((call) => call.args)).toEqual([
        simctlArgs("rename", data.udid, driverData.name),
        simctlArgs("boot", data.udid),
        simctlArgs("bootstatus", data.udid, "-b"),
        simctlArgs("shutdown", data.udid),
      ]);
    },
  );

  // why: the stderr CoreSimulator printed when a lease's boot failed on a loaded host (#2198).
  const interrupted = {
    code: 4,
    stderr:
      "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=4):\n" +
      "Unable to boot the Simulator.\nInterrupted system call\n" +
      "Failed to start launchd_sim: could not bind to session, launchd_sim may have crashed or quit responding\n",
    stdout: "",
  };

  it("a simctl boot CoreSimulator interrupts (code 4) twice is run again, and the third boot brings the device up (#2198)", async () => {
    const clock = new FakeClock();
    const udid = driverData.udid;
    const runner = new ScriptedProcessRunner([
      { match: simctl("rename", udid, driverData.name) },
      { match: simctl("boot", udid), result: interrupted },
      { match: simctl("boot", udid), result: interrupted },
      { match: simctl("boot", udid) },
      { match: simctl("bootstatus", udid, "-b") },
      { match: simctl("listapps", udid) },
    ]);
    const driver = await bootBudgetDriver(runner, clock, { full: { bootTimeoutMs: 300_000 } });

    const ready = driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);
    void ready.catch(() => undefined);
    await advanceUntil(clock, ready, { withinMs: 60_000, stepMs: 1_000 });

    expect((await settledValue(ready)) as unknown).toMatchObject({ address: udid });
    expect(runner.calls.map((call) => call.args)).toEqual([
      simctlArgs("rename", udid, driverData.name),
      simctlArgs("boot", udid),
      simctlArgs("boot", udid),
      simctlArgs("boot", udid),
      simctlArgs("bootstatus", udid, "-b"),
      simctlArgs("listapps", udid),
    ]);
  });

  it("a simctl boot CoreSimulator interrupts every time is run again only while ios.full.bootTimeoutMs lasts, then fails with its code 4 (#2198)", async () => {
    const clock = new FakeClock();
    const budgetMs = 287_000;
    const udid = driverData.udid;
    const bootStarts: number[] = [];
    const scripted: ProcessRunner = {
      run: () => Promise.reject(new Error("the driver runs commands through spawn")),
      spawn(command, args, options) {
        const isBoot = args.join(" ") === simctlArgs("boot", udid).join(" ");
        if (isBoot) bootStarts.push(clock.now());
        return new ScriptedProcessRunner([
          {
            match: { command, args: [...args] },
            ...(isBoot ? { onSpawn: () => clock.advance(40_000), result: interrupted } : {}),
          },
        ]).spawn(command, args, options);
      },
      spawnStreaming: () => {
        throw new Error("the driver streams nothing here");
      },
    };
    const driver = await bootBudgetDriver(scripted, clock, { full: { bootTimeoutMs: budgetMs } });

    const ready = driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);
    void ready.catch(() => undefined);
    await advanceUntil(clock, ready, { withinMs: budgetMs, stepMs: 100 });

    const failure = await settledValue(ready);
    expect(failure).toBeInstanceOf(DriverCrashError);
    expect((failure as Error).message).toBe(
      `simctl boot ${udid} exited with code 4: ${interrupted.stderr.trim()}`,
    );
    // why: each boot takes 40 s and the pause 1 s, so the seventh ends with exactly 1 s left, which a pause would spend and leave the next boot 0 ms.
    const first = bootStarts[0]!;
    expect(
      bootStarts.map((start) => start - first),
      "the boots start 1 s after the previous one ended, and none starts with less than 1 s left",
    ).toEqual([0, 41_000, 82_000, 123_000, 164_000, 205_000, 246_000]);
  });

  it("a simctl boot retry that hangs through the last millisecond fails with the interrupted boot's code 4, not BootTimeoutError (#2198)", async () => {
    const clock = new FakeClock();
    const budgetMs = 300_000;
    const udid = driverData.udid;
    const runner = new ScriptedProcessRunner([
      { match: simctl("rename", udid, driverData.name) },
      {
        match: simctl("boot", udid),
        onSpawn: () => clock.advance(budgetMs - 1_001),
        result: interrupted,
      },
      { hangs: true, match: simctl("boot", udid) },
    ]);
    const driver = await bootBudgetDriver(runner, clock, { full: { bootTimeoutMs: budgetMs } });

    const ready = driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);
    void ready.catch(() => undefined);
    await waitForCalls(runner, 2);
    await flushMicrotasks221();
    clock.advance(1_000);
    await waitForCalls(runner, 3);
    clock.advance(1);

    const failure = await settledValue(ready);
    expect(failure).toBeInstanceOf(DriverCrashError);
    expect((failure as Error).message).toBe(
      `simctl boot ${udid} exited with code 4: ${interrupted.stderr.trim()}`,
    );
  });

  it.each([
    {
      title: "code 4 without the interrupted text",
      code: 4,
      stderr: "Unable to boot the Simulator.\n",
    },
    { title: "the interrupted text under another code", code: 1, stderr: interrupted.stderr },
  ])("a simctl boot that fails with $title is not run again (#2198)", async ({ code, stderr }) => {
    const clock = new FakeClock();
    const udid = driverData.udid;
    const runner = new ScriptedProcessRunner([
      { match: simctl("rename", udid, driverData.name) },
      { match: simctl("boot", udid), result: { code, stderr, stdout: "" } },
      { match: simctl("boot", udid) },
    ]);
    const driver = await bootBudgetDriver(runner, clock, { full: { bootTimeoutMs: 300_000 } });

    const ready = driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);
    void ready.catch(() => undefined);
    await advanceUntil(clock, ready, { withinMs: 60_000, stepMs: 1_000 });

    const failure = await settledValue(ready);
    expect(failure).toBeInstanceOf(DriverCrashError);
    expect((failure as Error).message).toBe(
      `simctl boot ${udid} exited with code ${code}: ${stderr.trim()}`,
    );
    expect(runner.calls.filter((call) => call.args.includes("boot"))).toHaveLength(1);
  });
});
