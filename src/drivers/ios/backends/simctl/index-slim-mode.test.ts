import { iosDriverOver } from "../../test-driver.js";
import { it, expect, vi, describe } from "vitest";
import { BootTimeoutError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { startFakeSimslim } from "../../../../simslim/testing.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { type SlimSkippedFact } from "../../index.js";
import { supportsPersistentSlim } from "./slim-boot.js";
import { iosRuntimeVersionFromId } from "./runtime-version.js";
import { memorySourceDatabase } from "../../testing.js";
import {
  driverData,
  FaultyFilesystem,
  plantManagedDevice,
  createSlimDriver,
  prepareSlim,
  simctlArgs,
  overridesFolder,
  slimBootCalls,
  simctl,
  deviceRoot,
  instanceId,
  overridesRoot,
  waitForCalls,
  flushMicrotasks221,
  settledValue,
} from "../../test-slim.js";
import { prepareFull, slimOptions, spec } from "../../test-index.js";

// why: the signature and version checks are pure logic of the backend's parts, beside the driver's cases.
describe("iOS simulators", () => {
  describe("slim mode", () => {
    const slim18_5 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };

    it("parses simctl runtime ids into [major, minor], including edge cases", () => {
      expect(iosRuntimeVersionFromId("com.apple.CoreSimulator.SimRuntime.iOS-18-5")).toEqual([
        18, 5,
      ]);
      expect(iosRuntimeVersionFromId("com.apple.CoreSimulator.SimRuntime.iOS-26-0")).toEqual([
        26, 0,
      ]);
      expect(iosRuntimeVersionFromId("com.apple.CoreSimulator.SimRuntime.iOS-18")).toEqual([18, 0]);
      expect(iosRuntimeVersionFromId("com.apple.CoreSimulator.SimRuntime.iOS-18-5-1")).toEqual([
        18, 5,
      ]);
      expect(iosRuntimeVersionFromId("")).toBeUndefined();
      expect(iosRuntimeVersionFromId("garbage")).toBeUndefined();
    });

    it("parses a device-specific runtime id (iOS-27-2-iPhone19-4) to the version it names (#1064)", () => {
      // why: Xcode 27.2 installs `com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4` next to
      // `...iOS-27-2`; the suffix after the version names a device family, not a version part.
      expect(
        iosRuntimeVersionFromId("com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4"),
      ).toEqual([27, 2]);
    });

    it("gates persistent slim on iOS 18.5+ without falling into string comparison", () => {
      // why: A naive string/lexicographic compare would put "9.0" ahead of "18.5" -- the gate must
      // compare the parsed integers instead.
      expect(supportsPersistentSlim([18, 5])).toBe(true);
      expect(supportsPersistentSlim([26, 0])).toBe(true);
      expect(supportsPersistentSlim([9, 0])).toBe(false);
      expect(supportsPersistentSlim([18, 4])).toBe(false);
      expect(supportsPersistentSlim(undefined)).toBe(false);
    });

    it("ignores a full flag an older daemon stamped into driver data: the spec mode decides", async () => {
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      const stamped = { ...slim18_5, full: true };
      const runner = new ScriptedProcessRunner(slimBootCalls(stamped.udid));
      const driver = await createSlimDriver(runner, filesystem, slimOptions());

      const result = await driver.makeReady(
        { address: stamped.udid, deviceId: stamped.udid, driverData: stamped },
        prepareSlim,
      );

      expect(result.mode).toBe("slim");
    });

    it.each([
      {
        name: "full mode",
        runtimeId: slim18_5.runtimeId,
        options: { mode: "full", purpose: "prepare" } as const,
        skipped: undefined,
      },
      {
        name: "a purpose: 'recover' boot, which only reboots",
        runtimeId: slim18_5.runtimeId,
        options: { mode: "slim", purpose: "recover" } as const,
        skipped: undefined,
      },
      {
        name: "runtime 18.4",
        runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-4",
        options: prepareSlim,
        skipped: "runtime-too-old",
      },
      {
        name: "a runtime id that does not parse",
        runtimeId: "not-a-runtime-id",
        options: prepareSlim,
        skipped: "unknown-runtime",
      },
    ])(
      "touches no overrides file and runs no simslim for a device that must not be slimmed: $name",
      async ({ runtimeId, options, skipped }) => {
        const filesystem = new FaultyFilesystem();
        await plantManagedDevice(filesystem);
        filesystem.writes.length = 0;
        const data = { ...driverData, runtimeId };
        const renamed = options.purpose === "prepare";
        const runner = new ScriptedProcessRunner([
          ...(renamed ? [{ match: simctl("rename", data.udid, driverData.name) }] : []),
          { match: simctl("boot", data.udid) },
          { match: simctl("bootstatus", data.udid, "-b") },
          { match: simctl("listapps", data.udid) },
        ]);
        const onSlimmed = vi.fn();
        const onSlimSkipped = vi.fn();
        const { program, simslim } = await startFakeSimslim({ filesystem });
        const driver = await createSlimDriver(
          runner,
          filesystem,
          slimOptions(),
          onSlimmed,
          onSlimSkipped,
          false,
          new FakeClock(),
          undefined,
          simslim,
        );

        const result = await driver.makeReady(
          { address: data.udid, deviceId: data.udid, driverData: data },
          options,
        );

        expect(result).toEqual({
          backend: "simctl",
          address: data.udid,
          deviceId: data.udid,
          driverData: data,
          mode: "full",
        });
        expect(runner.calls.map((call) => call.args)).toEqual([
          ...(renamed ? [simctlArgs("rename", data.udid, driverData.name)] : []),
          simctlArgs("boot", data.udid),
          simctlArgs("bootstatus", data.udid, "-b"),
          simctlArgs("listapps", data.udid),
        ]);
        expect(program.simulatorCalls).toEqual([]);
        expect(filesystem.writes).toEqual([]);
        expect(await filesystem.exists(overridesFolder(data.udid))).toBe(false);
        expect(onSlimmed).not.toHaveBeenCalled();
        expect(onSlimSkipped.mock.calls.map(([fact]) => (fact as SlimSkippedFact).reason)).toEqual(
          skipped === undefined ? [] : [skipped],
        );
      },
    );

    it("times out the slim boot's bootstatus using slim.bootTimeoutMs, not the default 120s", async () => {
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: { command: "xcrun", args: simctlArgs("rename", slim18_5.udid, driverData.name) } },
        { match: { command: "xcrun", args: simctlArgs("boot", slim18_5.udid) } },
        {
          hangs: true,
          match: { command: "xcrun", args: simctlArgs("bootstatus", slim18_5.udid, "-b") },
        },
        { match: { command: "xcrun", args: simctlArgs("shutdown", slim18_5.udid) } },
      ]);
      const driver = await iosDriverOver({
        database: await memorySourceDatabase(),
        driverConfig: { deviceRoot },
        instanceId,
        simlockHome: "/home/.simlock",
        clock,
        filesystem,
        idGenerator: { generate: () => "device-1" },
        launchdOverridesRoot: overridesRoot,
        processRunner: runner,
        config: { slim: slimOptions() },
      });

      const ready = driver.makeReady(
        { address: slim18_5.udid, deviceId: slim18_5.udid, driverData: slim18_5 },
        prepareSlim,
      );

      await waitForCalls(runner, 3);
      const readyState = promiseState(ready);

      // why: Just past the default 120s: a boot timed against it would have given up by now.
      clock.advance(120_001);
      await flushMicrotasks221();
      expect(readyState.state).toBe("pending");

      clock.advance(300_000 - 120_001);
      expect(await settledValue(ready)).toBeInstanceOf(BootTimeoutError);
    });

    it("an operator's full iOS boot waits ios.full.bootTimeoutMs, then fails with BootTimeoutError", async () => {
      const slim18_4 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-4" };
      const cases = [
        { data: driverData, full: undefined, options: prepareFull, waitsMs: 300_000 },
        { data: driverData, full: 400_000, options: prepareFull, waitsMs: 400_000 },
        { data: slim18_4, full: 400_000, options: prepareSlim, waitsMs: 400_000 },
        { data: driverData, full: 400_000, options: recoverFull, waitsMs: 400_000 },
        { data: driverData, full: 400_000, options: recoverSlim, waitsMs: 400_000 },
        { data: slim18_5, full: 400_000, options: prepareSlim, waitsMs: 250_000 },
      ];
      for (const { data, full, options, waitsMs } of cases) {
        const filesystem = new MemoryFilesystem();
        await plantManagedDevice(filesystem);
        const clock = new FakeClock();
        const renamed = options.purpose === "prepare";
        const runner = new ScriptedProcessRunner([
          ...(renamed
            ? [
                {
                  match: {
                    command: "xcrun",
                    args: simctlArgs("rename", data.udid, driverData.name),
                  },
                },
              ]
            : []),
          { match: { command: "xcrun", args: simctlArgs("boot", data.udid) } },
          {
            hangs: true,
            match: { command: "xcrun", args: simctlArgs("bootstatus", data.udid, "-b") },
          },
          { match: { command: "xcrun", args: simctlArgs("shutdown", data.udid) } },
        ]);
        const driver = await iosDriverOver({
          database: await memorySourceDatabase(),
          driverConfig: { deviceRoot },
          instanceId,
          simlockHome: "/home/.simlock",
          clock,
          filesystem,
          idGenerator: { generate: () => "device-1" },
          launchdOverridesRoot: overridesRoot,
          processRunner: runner,
          config: {
            slim: slimOptions(250_000),
            ...(full === undefined ? {} : { full: { bootTimeoutMs: full } }),
          },
        });

        const ready = driver.makeReady(
          { address: data.udid, deviceId: data.udid, driverData: data },
          options,
        );
        await waitForCalls(runner, renamed ? 3 : 2);
        const readyState = promiseState(ready);

        clock.advance(waitsMs - 1);
        await flushMicrotasks221();
        expect(readyState.state, `${JSON.stringify({ full, options })} still waiting`).toBe(
          "pending",
        );

        clock.advance(1);
        expect(await settledValue(ready)).toBeInstanceOf(BootTimeoutError);
      }
    });

    it.each([
      { name: "slim spec", spec: { ...spec, mode: "slim" } as const },
      { name: "full spec", spec },
    ])(
      "quotes the cold-boot cost for a boot of a $name, since a slim boot is one boot",
      async (c) => {
        const driver = await createSlimDriver(
          new ScriptedProcessRunner([]),
          new MemoryFilesystem(),
          slimOptions(),
        );

        expect(driver.estimate({ operation: "boot" }, c.spec)).toBe(60_000);
      },
    );
  });
});

const recoverFull = { mode: "full", purpose: "recover" } as const;

const recoverSlim = { mode: "slim", purpose: "recover" } as const;
