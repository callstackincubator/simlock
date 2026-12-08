import { describe, expect, it } from "vitest";

import { BootTimeoutError } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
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
    runner: ScriptedProcessRunner,
    clock: FakeClock,
    config: (typeof bootBudgets)[number]["config"],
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
});
