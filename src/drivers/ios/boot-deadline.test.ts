import { describe, expect, it, vi } from "vitest";

import { BootTimeoutError, DriverCrashError } from "../../core/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { ScriptedProcessRunner, type ProcessRunner } from "../../ports/process/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { promiseState } from "../../test-support/promise-state.js";
import { IosSimctlDriver } from "./index.js";
import { memorySourceDatabase } from "./testing.js";
import {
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
} from "./test-slim.js";

const slim18_5 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };
const prepareFull = { mode: "full", purpose: "prepare" } as const;

// why: #1560 — ios.full/slim.bootTimeoutMs is one deadline from before `simctl boot`; index.test.ts is at its size limit.
describe("IosSimctlDriver boot deadline", () => {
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
      config: { slim: { bootTimeoutMs: 250_000, categories: ["widgets"] } },
      data: slim18_5,
      key: "ios.slim.bootTimeoutMs",
      options: prepareSlim,
    },
  ] as const;

  async function bootBudgetDriver(
    runner: ProcessRunner,
    clock: FakeClock,
    config: NonNullable<Parameters<typeof IosSimctlDriver.create>[0]["config"]>,
  ) {
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    return await IosSimctlDriver.create({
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

  it("a refresh of an already booted device boots again with only the time left of ios.full.bootTimeoutMs (#1560)", async () => {
    const clock = new FakeClock();
    const budgetMs = 400_000;
    const bootArgs = ["xcrun", "simctl", "boot", driverData.udid];
    const calls: { args: readonly string[]; options: unknown }[] = [];
    let boots = 0;
    const runner: ProcessRunner = {
      run: () => Promise.reject(new Error("the driver runs commands through spawn")),
      spawn(command, args, options) {
        calls.push({ args: [command, ...args], options });
        const isBoot = [command, ...args].join(" ") === bootArgs.join(" ");
        const isShutdown = args[1] === "shutdown";
        const first = isBoot && boots++ === 0;
        const entry = {
          match: { command, args: [...args] },
          ...(isBoot && !first ? { hangs: true } : {}),
          ...(first
            ? {
                onSpawn: () => clock.advance(100_000),
                result: {
                  code: 1,
                  stderr: "Unable to boot device in current state: Booted",
                  stdout: "",
                },
              }
            : {}),
          // why: the clipboard read-back (#1822) needs PlistBuddy's Print to answer false.
          ...(args[1]?.startsWith("Print ")
            ? { result: { code: 0, stderr: "", stdout: "false\n" } }
            : {}),
          ...(isShutdown ? { onSpawn: () => clock.advance(20_000) } : {}),
        };
        return new ScriptedProcessRunner([entry]).spawn(command, args, options);
      },
      spawnStreaming: () => {
        throw new Error("the driver streams nothing here");
      },
    };
    const driver = await IosSimctlDriver.create({
      database: await memorySourceDatabase(),
      driverConfig: { deviceSet: "default" },
      coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
      instanceId,
      simlockHome: "/home/.simlock",
      clock,
      filesystem: new MemoryFilesystem(),
      idGenerator: { generate: () => "device-1" },
      processRunner: runner,
      config: { full: { bootTimeoutMs: budgetMs } },
    });

    const ready = driver.makeReady(
      { address: driverData.udid, deviceId: driverData.udid, driverData },
      prepareFull,
    );
    void ready.catch(() => undefined);
    await vi.waitFor(() => expect(boots).toBe(2));
    const readyState = promiseState(ready);

    clock.advance(budgetMs - 120_000 - 1);
    await flushMicrotasks221();
    expect(readyState.state).toBe("pending");

    clock.advance(1);
    expect(await settledValue(ready)).toBeInstanceOf(BootTimeoutError);
  });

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
    const budgetMs = 300_000;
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
    await advanceUntil(clock, ready, { withinMs: budgetMs, stepMs: 1_000 });

    const failure = await settledValue(ready);
    expect(failure).toBeInstanceOf(DriverCrashError);
    expect((failure as Error).message).toBe(
      `simctl boot ${udid} exited with code 4: ${interrupted.stderr.trim()}`,
    );
    expect(bootStarts.length, "boots started").toBeGreaterThan(1);
    expect(Math.max(...bootStarts), "the last boot started inside the budget").toBeLessThan(
      budgetMs,
    );
  });
});
