import { iosDriverOver } from "../../test-driver.js";
import { afterEach, expect, describe, it } from "vitest";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import {
  exceptAllBut,
  createSlimDriver,
  deviceRoot,
  driverData,
  flushMicrotasks221,
  instanceId,
  plantManagedDevice,
  simctl,
  simctlArgs,
  waitForCalls,
} from "../../test-slim.js";

import { memorySourceDatabase } from "../../testing.js";
import {
  AnsweringRunner,
  RecordingLogger,
  UNSCOPED_LEGACY_CALLS,
  copyCreate,
  createDriver,
  listFixture,
  prepareFull,
  scopedRunners,
  seededDatabase,
  spec,
} from "../../test-index.js";

afterEach(() => {
  for (const call of scopedRunners.splice(0).flatMap((runner) => runner.calls)) {
    if (call.command !== "xcrun" || call.args[0] !== "simctl") continue;
    if (UNSCOPED_LEGACY_CALLS.has(call.args.join(" "))) continue;
    expect(call.args.slice(0, 3)).toEqual(["simctl", "--set", deviceRoot]);
  }
});

describe("iOS simulators naming a simulator at its boot", () => {
  const udid = driverData.udid;
  const boot = [
    simctlArgs("boot", udid),
    simctlArgs("bootstatus", udid, "-b"),
    simctlArgs("listapps", udid),
  ];

  it.each([
    {
      name: "a label",
      options: { mode: "full", purpose: "prepare", label: "feature-x" } as const,
      expected: [simctlArgs("rename", udid, "feature-x"), ...boot],
    },
    {
      name: "no label names it back to its stored name",
      options: { mode: "full", purpose: "prepare" } as const,
      expected: [simctlArgs("rename", udid, driverData.name), ...boot],
    },
    {
      name: "a recovery boot renames nothing",
      options: { mode: "full", purpose: "recover", label: "feature-x" } as const,
      expected: boot,
    },
    {
      name: "a rename that exits non-zero",
      rename: { code: 1, stderr: "Invalid device", stdout: "" },
      options: { mode: "full", purpose: "prepare", label: "feature-x" } as const,
      expected: [simctlArgs("rename", udid, "feature-x"), ...boot],
      warned: `could not rename ${udid} to feature-x: Invalid device`,
    },
    {
      name: "a rename that hangs past 5 s",
      rename: "hangs" as const,
      options: { mode: "full", purpose: "prepare", label: "feature-x" } as const,
      expected: [simctlArgs("rename", udid, "feature-x"), ...boot],
      warned: `could not rename ${udid} to feature-x: timed out after 5000ms`,
    },
  ])("runs simctl rename before simctl boot on a prepare boot: $name", async (c) => {
    const renames = c.expected.length > boot.length;
    const runner = new ScriptedProcessRunner([
      ...(!renames
        ? []
        : [
            {
              match: simctl("rename", udid, c.expected[0]![5]!),
              ...(c.rename === "hangs"
                ? { hangs: true }
                : c.rename === undefined
                  ? {}
                  : { result: c.rename }),
            },
          ]),
      { match: simctl("boot", udid) },
      { match: simctl("bootstatus", udid, "-b") },
      { match: simctl("listapps", udid) },
    ]);
    scopedRunners.push(runner);
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const driver = await createSlimDriver(
      runner,
      new MemoryFilesystem(),
      { bootTimeoutMs: 300_000, except: exceptAllBut("widgets") },
      undefined,
      undefined,
      false,
      clock,
      logger,
    );

    const ready = driver.makeReady({ address: udid, deviceId: udid, driverData }, c.options);
    if (c.rename === "hangs") {
      const state = promiseState(ready);
      await waitForCalls(runner, 1);
      clock.advance(4_999);
      await flushMicrotasks221();
      expect(state.state).toBe("pending");
      clock.advance(1);
      await flushMicrotasks221();
    }
    const device = await ready;

    expect(device.address).toBe(udid);
    expect(runner.calls.map((call) => call.args)).toEqual(c.expected);
    expect(logger.warnings).toEqual(c.warned === undefined ? [] : [c.warned]);
  });

  it.each([
    { name: "the simlock set", set: "simlock", args: simctlArgs("rename", udid, "feature-x") },
    {
      name: "Xcode's set",
      set: "default",
      args: ["simctl", "rename", udid, "feature-x"],
    },
    {
      name: "a rename that exits non-zero",
      set: "simlock",
      args: simctlArgs("rename", udid, "feature-x"),
      rename: { code: 1, stderr: "Invalid device", stdout: "" },
      warned: `could not rename ${udid} to feature-x: Invalid device`,
    },
    {
      name: "a rename that hangs past 5 s",
      set: "simlock",
      args: simctlArgs("rename", udid, "feature-x"),
      rename: "hangs" as const,
      warned: `could not rename ${udid} to feature-x: timed out after 5000ms`,
    },
  ])("nameForLease runs simctl rename once with the label and resolves: $name", async (c) => {
    const runner = new ScriptedProcessRunner([
      {
        match: { args: c.args, command: "xcrun" },
        ...(c.rename === "hangs"
          ? { hangs: true }
          : c.rename === undefined
            ? {}
            : { result: c.rename }),
      },
    ]);
    if (c.set === "simlock") scopedRunners.push(runner);
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const driver = await iosDriverOver({
      database: await memorySourceDatabase(),
      clock,
      coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
      driverConfig: c.set === "simlock" ? { deviceRoot } : { deviceSet: "default" },
      filesystem: new MemoryFilesystem(),
      idGenerator: { generate: () => "device-1" },
      instanceId,
      logger,
      processRunner: runner,
      simlockHome: "/home/.simlock",
    });

    const named = driver.nameForLease({ address: udid, deviceId: udid, driverData }, "feature-x");
    if (c.rename === "hangs") {
      const state = promiseState(named);
      await waitForCalls(runner, 1);
      clock.advance(4_999);
      await flushMicrotasks221();
      expect(state.state).toBe("pending");
      clock.advance(1);
      await flushMicrotasks221();
    }
    await expect(named).resolves.toBeUndefined();

    expect(runner.calls.map((call) => call.args)).toEqual([c.args]);
    expect(logger.warnings).toEqual(c.warned === undefined ? [] : [c.warned]);
  });

  it.each([
    {
      name: "a rename that exits non-zero",
      failure: { code: 1, stderr: "Invalid device", stdout: "" },
    },
    { name: "a rename that hangs past 5 s", failure: "hangs" as const },
  ])(
    "a failed rename leaves the name unknown, so the next rename runs, also to the name known before it: $name",
    async (c) => {
      const rename = (name: string) => simctl("rename", udid, name);
      const runner = new ScriptedProcessRunner([
        { match: rename("feature-x") },
        {
          match: rename("other"),
          ...(c.failure === "hangs" ? { hangs: true } : { result: c.failure }),
        },
        { match: rename("feature-x") },
      ]);
      scopedRunners.push(runner);
      const clock = new FakeClock();
      const driver = await iosDriverOver({
        database: await memorySourceDatabase(),
        clock,
        coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
        driverConfig: { deviceRoot },
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        logger: new RecordingLogger(),
        processRunner: runner,
        simlockHome: "/home/.simlock",
      });
      const device = { address: udid, deviceId: udid, driverData };

      await driver.nameForLease(device, "feature-x");
      await driver.nameForLease(device, "feature-x");
      expect(runner.calls, "a name already known is not renamed again").toHaveLength(1);

      const failing = driver.nameForLease(device, "other");
      if (c.failure === "hangs") {
        await waitForCalls(runner, 2);
        clock.advance(5_000);
        await flushMicrotasks221();
      }
      await failing;
      await driver.nameForLease(device, "feature-x");

      expect(runner.calls.map((call) => call.args)).toEqual([
        simctlArgs("rename", udid, "feature-x"),
        simctlArgs("rename", udid, "other"),
        simctlArgs("rename", udid, "feature-x"),
      ]);
    },
  );

  it("renames a simulator only when the wanted name is not the one it has: not at its first boot without a label, and back to its stored name after a label", async () => {
    const runner = new AnsweringRunner((args) =>
      args.includes("list") ? listFixture : args.includes("create") ? `${udid}\n` : "",
    );
    const filesystem = new MemoryFilesystem();
    const driver = await createDriver(runner, new FakeClock(), filesystem, await seededDatabase());
    await plantManagedDevice(filesystem);
    const renames = () =>
      runner.calls.map((call) => call.args).filter((args) => args[3] === "rename");

    const device = await driver.provision(spec);
    expect(runner.calls.map((call) => call.args)).toContainEqual(copyCreate().args);
    await driver.makeReady(device, prepareFull);
    expect(renames(), "the boot of a simulator just created with its stored name").toEqual([]);

    await driver.nameForLease(device, "feature-x");
    await driver.makeReady(device, { ...prepareFull, label: "feature-x" });
    expect(renames(), "a label, then a boot with the same label").toEqual([
      simctlArgs("rename", udid, "feature-x"),
    ]);

    await driver.makeReady(device, prepareFull);
    expect(renames().slice(1), "a boot without a label after one with a label").toEqual([
      simctlArgs("rename", udid, "simlock-device-1"),
    ]);
  });
});
