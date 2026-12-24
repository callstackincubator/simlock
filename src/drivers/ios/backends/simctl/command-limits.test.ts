import { describe, expect, it } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import {
  exceptAllBut,
  FaultyFilesystem,
  createSlimDriver,
  driverData,
  flushMicrotasks221,
  plantManagedDevice,
  prepareSlim,
  simctl,
  slimBootCalls,
  waitForCalls,
} from "../../test-slim.js";
import {
  createDriver,
  listDevicesInvocation,
  listFixture,
  listInvocation,
  prepareFull,
  spec,
  throwawaySeedSteps,
  throwawayUdid,
} from "../../test-index.js";

interface Hanging {
  readonly runner: ScriptedProcessRunner;
  readonly clock: FakeClock;
  readonly done: Promise<unknown>;
}

const udid = driverData.udid;
const device = { address: udid, deviceId: udid, driverData };
async function onSimulator(
  calls: readonly { readonly command: string; readonly args: string[] }[],
  act: (driver: Awaited<ReturnType<typeof createDriver>>) => Promise<unknown>,
): Promise<Hanging> {
  const runner = new ScriptedProcessRunner([
    ...calls.map((match, index) => ({ hangs: index === calls.length - 1, match })),
    // why: what the driver runs after a limit has passed (the delete after a shutdown).
    { match: simctl("delete", udid) },
  ]);
  const clock = new FakeClock();
  const driver = await createDriver(runner, clock);
  return { clock, done: act(driver), runner };
}

async function seedBootstatus(fullBootTimeoutMs?: number): Promise<Hanging> {
  const runner = new ScriptedProcessRunner([
    { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
    ...throwawaySeedSteps()
      .slice(0, 3)
      .map((step, index) => ({ ...step, hangs: index === 2 })),
    // why: what a make runs after its boot's limit has passed.
    ...["shutdown", "shutdown", "delete"].map((op) => ({ match: simctl(op, throwawayUdid) })),
  ]);
  const clock = new FakeClock();
  const driver = await createDriver(
    runner,
    clock,
    undefined,
    undefined,
    undefined,
    fullBootTimeoutMs,
  );
  return { clock, done: driver.provision(spec), runner };
}

async function readback(): Promise<Hanging> {
  const filesystem = new FaultyFilesystem();
  await plantManagedDevice(filesystem);
  const runner = new ScriptedProcessRunner(
    slimBootCalls(udid, "").map(({ match }, index) => ({ hangs: index === 4, match })),
  );
  const clock = new FakeClock();
  const slim = { bootTimeoutMs: 300_000, except: exceptAllBut("widgets") };
  const driver = await createSlimDriver(
    runner,
    filesystem,
    slim,
    undefined,
    undefined,
    false,
    clock,
  );
  const runtimeId = "com.apple.CoreSimulator.SimRuntime.iOS-18-5";
  const slimmed = { ...device, driverData: { ...driverData, runtimeId } };
  return { clock, done: driver.makeReady(slimmed, prepareSlim), runner };
}

describe("iOS command limits", () => {
  it.each([
    {
      hang: 1,
      limitMs: 30_000,
      start: () => onSimulator([listInvocation], (driver) => driver.listCatalog()),
      title: "simctl list devicetypes runtimes",
    },
    {
      hang: 1,
      limitMs: 30_000,
      start: () => onSimulator([listDevicesInvocation], (driver) => driver.listManaged()),
      title: "simctl list devices",
    },
    {
      hang: 1,
      limitMs: 30_000,
      start: () => onSimulator([simctl("shutdown", udid)], (driver) => driver.destroy(device)),
      title: "simctl shutdown",
    },
    {
      hang: 2,
      limitMs: 30_000,
      start: () =>
        onSimulator([simctl("shutdown", udid), simctl("delete", udid)], (driver) =>
          driver.destroy(device),
        ),
      title: "simctl delete",
    },
    {
      hang: 4,
      limitMs: 30_000,
      start: () =>
        onSimulator(
          [
            simctl("rename", udid, driverData.name),
            simctl("boot", udid),
            simctl("bootstatus", udid, "-b"),
            simctl("listapps", udid),
          ],
          (driver) => driver.makeReady(device, prepareFull),
        ),
      title: "simctl listapps",
    },
    {
      hang: 4,
      limitMs: 300_000,
      start: () => seedBootstatus(),
      title: "simctl bootstatus of a seed being made, with ios.full.bootTimeoutMs unset,",
    },
    {
      hang: 4,
      limitMs: 400_000,
      start: () => seedBootstatus(400_000),
      title: "simctl bootstatus of a seed being made, with ios.full.bootTimeoutMs 400000,",
    },
    { hang: 5, limitMs: 120_000, start: readback, title: "launchctl print-disabled" },
  ])(
    "a hung $title is ended by the clock at $limitMs ms and not 1 ms before, and is spawned with no limit of its own",
    async ({ hang, limitMs, start }) => {
      const { clock, done, runner } = await start();
      void done.catch(() => undefined);
      await waitForCalls(runner, hang);
      const command = promiseState(runner.handles[hang - 1]!.wait());

      clock.advance(limitMs - 1);
      await flushMicrotasks221();
      expect(command.state).toBe("pending");
      clock.advance(1);
      await flushMicrotasks221();
      expect(command.state).toBe("fulfilled");

      expect(runner.calls[hang - 1]?.options).toEqual({});
    },
  );
});
