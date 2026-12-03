import { join } from "node:path";
import { afterEach, expect, it, vi, describe } from "vitest";
import { DriverCrashError } from "../../core/index.js";
import {
  ScriptedProcessRunner,
  MemoryFilesystem,
  FakeClock,
  type ProcessResult,
  type ProcessRunner,
  type ProcessRunOptions,
  type ProcessHandle,
} from "../../ports/index.js";
import { promiseState } from "../../test-support/promise-state.js";
import { IosSimctlDriver } from "./index.js";
import { memorySourceDatabase, plantSource } from "./testing.js";
import {
  deviceRoot,
  sourcesSetPath,
  driverData,
  plantManagedDevice,
  waitForCalls,
  simctl,
  instanceId,
  unownedSourcesSet,
} from "./test-slim.js";
import {
  UNSCOPED_LEGACY_CALLS,
  createDriver,
  listFixture,
  listInvocation,
  scopedRunners,
  plantSeedClone,
  RecordingLogger,
  seedUdid,
  seededDatabase,
  sourcesSimctl,
  spec,
  throwawaySeedSteps,
  throwawayUdid,
  copyCreate,
} from "./test-index.js";

/**
 * why: The one global invariant, asserted over everything every test in this file recorded
 * rather than per call site: scoping is what makes ownership provable, so a spawn that
 * reached `xcrun` without `simctl --set <root>` in front of it would address the machine's
 * default device set (safety rule 8). Per-test argv equality proves today's calls are
 * scoped; only this proves the next one added is, whether or not it goes through
 * `#invokeSimctl`.
 */
afterEach(() => {
  for (const call of scopedRunners.splice(0).flatMap((runner) => runner.calls)) {
    // why: Not every spawn addresses a device: `xcodebuild -downloadPlatform` installs a runtime
    // and has no device set to point at. The invariant is about the calls that *do* -- a
    // `simctl` that reached the machine's default set is the leak this guards.
    if (call.command !== "xcrun" || call.args[0] !== "simctl") continue;
    if (UNSCOPED_LEGACY_CALLS.has(call.args.join(" "))) continue;
    expect(call.args.slice(0, 2)).toEqual(["simctl", "--set"]);
    expect([deviceRoot, sourcesSetPath]).toContain(call.args[2]);
  }
});

describe("IosSimctlDriver", () => {
  it("provisions a copy of the kind's seed, making the seed first when there is none", async () => {
    const copyUdid = "00000000-0000-0000-0000-000000000002";
    const database = await memorySourceDatabase();
    const rowsWhenCreated: unknown[] = [];
    const seedCreate = simctl(
      "create",
      "simlock-seed-device-1",
      driverData.deviceTypeId,
      driverData.runtimeId,
    );
    const cloneInvocation = copyCreate();
    const [create, ...afterCreate] = throwawaySeedSteps();
    const runner = new ScriptedProcessRunner([
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      {
        ...create,
        match: seedCreate,
        onSpawn: () => {
          rowsWhenCreated.push(
            ...database.prepare("SELECT state, udid FROM ios_source_data").all(),
          );
        },
      },
      ...afterCreate,
      { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${driverData.udid}\n` } },
      { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${copyUdid}\n` } },
    ]);
    const filesystem = new ModeRecordingFilesystem();
    const driver = await createDriver(runner, new FakeClock(), filesystem, database);
    await plantManagedDevice(filesystem);
    await plantSeedClone(filesystem);
    await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);

    await expect(driver.provision(spec)).resolves.toEqual({
      address: driverData.udid,
      deviceId: driverData.udid,
      driverData: { ...driverData, lineage: [throwawayUdid.toUpperCase()] },
    });
    expect(
      rowsWhenCreated,
      "the seed's row is making, with no simulator yet, when create runs",
    ).toEqual([{ state: "making", udid: null }]);
    expect(
      filesystem.mkdirpModes.get(sourcesSetPath),
      "under deviceSet simlock the sources set is asked for private to the user",
    ).toBe(0o700);
    expect(runner.calls).toEqual([
      { ...listInvocation, options: {} },
      { ...seedCreate, options: {} },
      { ...simctl("boot", throwawayUdid), options: {} },
      { ...simctl("bootstatus", throwawayUdid, "-b"), options: {} },
      { ...simctl("listapps", throwawayUdid), options: {} },
      { ...simctl("shutdown", throwawayUdid), options: {} },
      {
        ...simctl("clone", throwawayUdid, "simlock-seed-device-1", sourcesSetPath),
        options: {},
      },
      { ...simctl("delete", throwawayUdid), options: {} },
      { ...cloneInvocation, options: {} },
    ]);

    await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: copyUdid });
    expect(runner.calls.slice(9)).toEqual([{ ...cloneInvocation, options: {} }]);
  });

  it.each([
    { label: "it passes its time limit", message: "timed out after 30000ms", deleteFails: false },
    {
      label: "perl cannot start",
      message: "spawn /usr/bin/perl ENOENT",
      deleteFails: false,
    },
    {
      label: "the delete of the created simulator fails too",
      message: "clone of /Devices/sources/x/data failed",
      deleteFails: true,
    },
  ])(
    "a fast copy that fails deletes the created simulator, copies with simctl clone, logs it once and uses simctl clone from then on ($label)",
    async ({ message, deleteFails }) => {
      const createdUdid = "00000000-0000-0000-0000-000000000002";
      const copiedUdid = "00000000-0000-0000-0000-000000000003";
      const laterUdid = "00000000-0000-0000-0000-000000000004";
      class CloneFails extends MemoryFilesystem {
        override async cloneTree(): Promise<void> {
          throw new Error(message);
        }
      }
      const filesystem = new CloneFails();
      const logger = new RecordingLogger();
      const clone = sourcesSimctl("clone", seedUdid, driverData.name, deviceRoot);
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${createdUdid}\n` } },
        {
          match: simctl("delete", createdUdid),
          ...(deleteFails ? { result: { code: 1, stderr: "busy", stdout: "" } } : {}),
        },
        { match: clone, result: { code: 0, stderr: "", stdout: `${copiedUdid}\n` } },
        { match: clone, result: { code: 0, stderr: "", stdout: `${laterUdid}\n` } },
      ]);
      const driver = await createDriver(
        runner,
        new FakeClock(),
        filesystem,
        await seededDatabase(),
        logger,
      );
      for (const udid of [createdUdid, copiedUdid, laterUdid]) {
        await filesystem.mkdirp(`${deviceRoot}/${udid}/data`);
      }

      await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: copiedUdid });
      await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: laterUdid });

      expect(runner.calls.map((call) => call.args[3])).toEqual([
        "list",
        "create",
        "delete",
        "clone",
        "clone",
      ]);
      expect(logger.warnings).toEqual([
        `fast copy failed (${message}); copying with simctl clone until the daemon restarts`,
        ...(deleteFails
          ? [expect.stringContaining(`could not delete simulator ${createdUdid}`)]
          : []),
      ]);
      expect(logger.debugs.filter((line) => line.startsWith("copied "))).toEqual([
        expect.stringMatching(new RegExp(`^copied ${copiedUdid} in \\d+ ms by simctl clone$`)),
        expect.stringMatching(new RegExp(`^copied ${laterUdid} in \\d+ ms by simctl clone$`)),
      ]);
    },
  );

  it.each([
    { label: "a seed", baseline: false },
    { label: "a baseline of another device type and runtime than the request's", baseline: true },
  ])(
    "provisions a copy with simctl create and one clone of the source's data, without simctl clone ($label)",
    async ({ baseline }) => {
      const copyUdid = "00000000-0000-0000-0000-000000000002";
      const sourceUdid = "00000000-0000-0000-0000-0000000000bb";
      const kind = baseline
        ? {
            deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro",
            runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-4",
          }
        : { deviceTypeId: driverData.deviceTypeId, runtimeId: driverData.runtimeId };
      const database = baseline
        ? plantSource(await seededDatabase(), {
            ...kind,
            kind: "baseline",
            lineage: ["AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB"],
            udid: sourceUdid,
          })
        : await seededDatabase();
      const clones: { from: string; to: string; timeoutMs: number }[] = [];
      class RecordingClone extends MemoryFilesystem {
        override async cloneTree(from: string, to: string, options: { timeoutMs: number }) {
          clones.push({ from, to, timeoutMs: options.timeoutMs });
          return super.cloneTree(from, to, options);
        }
      }
      const filesystem = new RecordingClone();
      const clock = new FakeClock(1_000);
      const logger = new RecordingLogger();
      const list = { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } };
      const runner = new ScriptedProcessRunner([
        ...(baseline ? [list] : []),
        list,
        {
          match: simctl("create", driverData.name, kind.deviceTypeId, kind.runtimeId),
          onSpawn: () => {
            clock.advance(250);
            void filesystem
              .mkdirp(`${deviceRoot}/${copyUdid}/data`)
              .then(() =>
                filesystem.writeFileAtomic(`${deviceRoot}/${copyUdid}/data/fresh.txt`, "fresh"),
              );
          },
          result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
        },
      ]);
      const driver = await createDriver(runner, clock, filesystem, database, logger);
      const sourceData = `${sourcesSetPath}/${baseline ? sourceUdid : seedUdid}/data`;
      await filesystem.writeFileAtomic(`${sourceData}/kept.txt`, "source data");

      await expect(
        driver.provision(
          spec,
          baseline ? { source: `planted-${sourceUdid}-${kind.runtimeId}` } : undefined,
        ),
      ).resolves.toMatchObject({ deviceId: copyUdid });

      expect(runner.calls.map((call) => call.args[3])).toEqual(
        baseline ? ["list", "list", "create"] : ["list", "create"],
      );
      expect(await filesystem.readFile(`${deviceRoot}/${copyUdid}/data/kept.txt`)).toBe(
        "source data",
      );
      expect(await filesystem.exists(`${deviceRoot}/${copyUdid}/data/fresh.txt`)).toBe(false);
      expect(clones).toEqual([
        { from: sourceData, to: `${deviceRoot}/${copyUdid}/data`, timeoutMs: 30_000 },
      ]);
      expect(logger.debugs.filter((line) => line.startsWith("copied "))).toEqual([
        `copied ${copyUdid} in 250 ms by fast copy`,
      ]);
    },
  );

  it.each([
    { label: "it passes its time limit", message: "timed out after 30000ms", deleteFails: false },
    {
      label: "perl cannot start",
      message: "spawn /usr/bin/perl ENOENT",
      deleteFails: false,
    },
    {
      label: "the delete of the created simulator fails too",
      message: "clone of /Devices/sources/x/data failed",
      deleteFails: true,
    },
  ])(
    "a fast copy that fails deletes the created simulator, copies with simctl clone, logs it once and uses simctl clone from then on ($label)",
    async ({ message, deleteFails }) => {
      const createdUdid = "00000000-0000-0000-0000-000000000002";
      const copiedUdid = "00000000-0000-0000-0000-000000000003";
      const laterUdid = "00000000-0000-0000-0000-000000000004";
      class CloneFails extends MemoryFilesystem {
        override async cloneTree(): Promise<void> {
          throw new Error(message);
        }
      }
      const filesystem = new CloneFails();
      const logger = new RecordingLogger();
      const clone = sourcesSimctl("clone", seedUdid, driverData.name, deviceRoot);
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${createdUdid}\n` } },
        {
          match: simctl("delete", createdUdid),
          ...(deleteFails ? { result: { code: 1, stderr: "busy", stdout: "" } } : {}),
        },
        { match: clone, result: { code: 0, stderr: "", stdout: `${copiedUdid}\n` } },
        { match: clone, result: { code: 0, stderr: "", stdout: `${laterUdid}\n` } },
      ]);
      const driver = await createDriver(
        runner,
        new FakeClock(),
        filesystem,
        await seededDatabase(),
        logger,
      );
      for (const udid of [createdUdid, copiedUdid, laterUdid]) {
        await filesystem.mkdirp(`${deviceRoot}/${udid}/data`);
      }

      await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: copiedUdid });
      await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: laterUdid });

      expect(runner.calls.map((call) => call.args[3])).toEqual([
        "list",
        "create",
        "delete",
        "clone",
        "clone",
      ]);
      expect(logger.warnings).toEqual([
        `fast copy failed (${message}); copying with simctl clone until the daemon restarts`,
        ...(deleteFails
          ? [expect.stringContaining(`could not delete simulator ${createdUdid}`)]
          : []),
      ]);
      expect(logger.debugs.filter((line) => line.startsWith("copied "))).toEqual([
        expect.stringMatching(new RegExp(`^copied ${copiedUdid} in \\d+ ms by simctl clone$`)),
        expect.stringMatching(new RegExp(`^copied ${laterUdid} in \\d+ ms by simctl clone$`)),
      ]);
    },
  );

  it("a seed is not deleted between the create of its copy and the end of the clone of its data", async () => {
    const copyUdid = "00000000-0000-0000-0000-000000000002";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    class SlowClone extends MemoryFilesystem {
      override async cloneTree(from: string, to: string, options: { timeoutMs: number }) {
        await held;
        return super.cloneTree(from, to, options);
      }
    }
    const filesystem = new SlowClone();
    const runner = new ScriptedProcessRunner([
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${copyUdid}\n` } },
      { match: sourcesSimctl("shutdown", seedUdid) },
      { match: sourcesSimctl("delete", seedUdid) },
    ]);
    const driver = await createDriver(runner, new FakeClock(), filesystem, await seededDatabase());
    await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
    await driver.resolveSpec({ model: "iPhone 16", osVersion: "26.5", platform: "ios" });
    const [listed] = await driver.listSources();

    const provision = driver.provision(spec);
    await waitForCalls(runner, 3);
    const destroyed = driver.destroySource(listed?.id ?? "");
    const destroy = promiseState(destroyed);
    for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();

    expect(destroy.state).toBe("pending");
    expect(runner.calls.map((call) => call.args[3])).toEqual(["list", "list", "create"]);

    release();
    await provision;
    await destroyed;

    expect(runner.calls.map((call) => call.args[3])).toEqual([
      "list",
      "list",
      "create",
      "shutdown",
      "delete",
    ]);
  });

  it.each([
    {
      label: "data appears while the first clone runs: removed, one more clone",
      refusals: 1,
      appears: true,
      clones: 2,
      fallback: false,
    },
    {
      label: "refused three times with data there each time: the fast copy fails",
      refusals: 3,
      appears: true,
      clones: 3,
      fallback: true,
    },
    {
      label: "refused with data absent: the fast copy fails at once",
      refusals: 1,
      appears: false,
      clones: 1,
      fallback: true,
    },
  ])(
    "a clone of the data that is refused is retried only while the new simulator's data folder is there, three calls at most ($label)",
    async ({ refusals, appears, clones, fallback }) => {
      const createdUdid = "00000000-0000-0000-0000-000000000002";
      const copiedUdid = "00000000-0000-0000-0000-000000000003";
      let calls = 0;
      class RefusingClone extends MemoryFilesystem {
        override async cloneTree(from: string, to: string, options: { timeoutMs: number }) {
          calls += 1;
          if (calls > refusals) return super.cloneTree(from, to, options);
          if (appears) await this.mkdirp(to);
          throw new Error(`clone of ${from} failed`);
        }
      }
      const filesystem = new RefusingClone();
      const logger = new RecordingLogger();
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${createdUdid}\n` } },
        ...(fallback
          ? [
              { match: simctl("delete", createdUdid) },
              {
                match: sourcesSimctl("clone", seedUdid, driverData.name, deviceRoot),
                result: { code: 0, stderr: "", stdout: `${copiedUdid}\n` },
              },
            ]
          : []),
      ]);
      const driver = await createDriver(
        runner,
        new FakeClock(),
        filesystem,
        await seededDatabase(),
        logger,
      );
      for (const udid of [createdUdid, copiedUdid]) {
        await filesystem.mkdirp(`${deviceRoot}/${udid}/data`);
      }
      await filesystem.rm(`${deviceRoot}/${createdUdid}/data`);

      await expect(driver.provision(spec)).resolves.toMatchObject({
        deviceId: fallback ? copiedUdid : createdUdid,
      });

      expect(calls).toBe(clones);
      expect(logger.warnings).toEqual(
        fallback
          ? [
              `fast copy failed (clone of ${sourcesSetPath}/${seedUdid}/data failed); copying with simctl clone until the daemon restarts`,
            ]
          : [],
      );
    },
  );

  it.each([
    {
      label: "exits non-zero",
      result: { code: 1, stderr: "No space left on device", stdout: "" },
      message: "No space left on device",
    },
    {
      label: "prints no UDID",
      result: { code: 0, stderr: "", stdout: "\n" },
      message: "simctl create returned no device UDID",
    },
    {
      label: "prints a path where a UDID belongs",
      result: { code: 0, stderr: "", stdout: "../..\n" },
      message: "simctl create returned no device UDID",
    },
  ])(
    "a copy's simctl create that $label makes the provision throw and keeps the seed and its row",
    async ({ result, message }) => {
      const database = await seededDatabase();
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: copyCreate(), result },
      ]);
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await plantSeedClone(filesystem);
      const driver = await createDriver(runner, new FakeClock(), filesystem, database);

      const error = await driver.provision(spec).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DriverCrashError);
      expect((error as Error).message).toContain(message);
      expect(runner.calls.map((call) => call.args[3])).toEqual(["list", "create"]);
      expect(database.prepare("SELECT udid, state FROM ios_source_data").all()).toEqual([
        { state: "ready", udid: seedUdid },
      ]);
    },
  );

  it("two provisions at once make one seed, and the clones of one seed run one at a time", async () => {
    const copyUdid = "00000000-0000-0000-0000-000000000002";
    const cloneInvocation = copyCreate();
    const runner = new ScriptedProcessRunner([
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      ...throwawaySeedSteps(),
      { hangs: true, match: cloneInvocation },
      { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${copyUdid}\n` } },
    ]);
    const filesystem = new MemoryFilesystem();
    const clock = new FakeClock();
    const driver = await createDriver(runner, clock, filesystem);
    await plantManagedDevice(filesystem);
    await plantSeedClone(filesystem);
    await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
    const clones = (): number =>
      runner.calls.filter((call) => call.args[3] === "create" && call.args[4] === driverData.name)
        .length;

    const first = driver.provision(spec);
    const second = driver.provision(spec);
    const firstSettled = first.catch((caught: unknown) => caught);
    await waitForCalls(runner, 10);

    expect(
      runner.calls.filter((call) => call.args[4] === "simlock-seed-device-1"),
      "one seed is made",
    ).toHaveLength(1);
    for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
    expect(clones()).toBe(1);

    clock.advance(30_000);

    expect(await firstSettled).toBeInstanceOf(DriverCrashError);
    await expect(second).resolves.toMatchObject({ deviceId: copyUdid });
    expect(clones()).toBe(2);
  });

  it.each([
    {
      call: "a provision's clone",
      act: (driver: IosSimctlDriver) => driver.provision(spec),
      seeded: true,
      steps: [{ hangs: true, match: copyCreate() }],
    },
    {
      call: "a seed's create",
      act: (driver: IosSimctlDriver) => driver.provision(spec),
      seeded: false,
      steps: [
        {
          hangs: true,
          match: simctl(
            "create",
            "simlock-seed-device-1",
            driverData.deviceTypeId,
            driverData.runtimeId,
          ),
        },
      ],
    },
    {
      call: "a baseline's clone",
      act: (driver: IosSimctlDriver) =>
        driver.saveSource({
          address: driverData.udid,
          deviceId: driverData.udid,
          driverData,
          physical: false,
        }),
      seeded: false,
      steps: [
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: simctl("shutdown", driverData.udid) },
        {
          hangs: true,
          match: simctl("clone", driverData.udid, "simlock-baseline-device-1", sourcesSetPath),
        },
      ],
    },
  ])("$call waits ios.simulator.createTimeoutMs", async ({ act, seeded, steps }) => {
    const runner = new ScriptedProcessRunner([
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      ...steps,
    ]);
    scopedRunners.push(runner);
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    await plantSeedClone(filesystem);
    const clock = new FakeClock();
    const config = { simulator: { audio: true, createTimeoutMs: 120_000, headless: true } };
    const driver = await IosSimctlDriver.create({
      clock,
      config,
      database: seeded ? await seededDatabase() : await memorySourceDatabase(),
      driverConfig: { deviceRoot },
      filesystem,
      idGenerator: { generate: () => "device-1" },
      instanceId,
      processRunner: runner,
      simlockHome: "/home/.simlock",
    });
    await driver.resolveSpec({ model: "iPhone 16", osVersion: "26.5", platform: "ios" });

    const outcome = act(driver);
    const settled = outcome.catch((error: unknown) => error);
    const state = promiseState(outcome);
    await waitForCalls(runner, steps.length + 1);
    clock.advance(119_999);
    for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();

    expect(state.state).toBe("pending");
    clock.advance(1);
    for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
    expect(state.state).toBe("rejected");
    expect(await settled).toMatchObject({
      message: expect.stringMatching(/timed out after 120000ms$/),
    });
  });

  const coreSimulatorRoot = "/CoreSim";

  it.each([
    {
      call: "a provision's clone under deviceSet default",
      act: (driver: IosSimctlDriver) => driver.provision(spec),
      deleteArgs: (udid: string) => ["simctl", "delete", udid],
      hung: ["simctl", "create", driverData.name, driverData.deviceTypeId, driverData.runtimeId],
      isDefault: true,
      seeded: true,
      steps: [],
    },
    {
      call: "a seed's create",
      act: (driver: IosSimctlDriver) => driver.provision(spec),
      deleteArgs: (udid: string) => simctl("delete", udid).args,
      hung: simctl("create", "simlock-seed-device-1", driverData.deviceTypeId, driverData.runtimeId)
        .args,
      isDefault: false,
      seeded: false,
      steps: [],
    },
    {
      call: "a baseline's clone",
      act: (driver: IosSimctlDriver) =>
        driver.saveSource({
          address: driverData.udid,
          deviceId: driverData.udid,
          driverData,
          physical: false,
        }),
      deleteArgs: (udid: string) => sourcesSimctl("delete", udid).args,
      hung: simctl("clone", driverData.udid, "simlock-baseline-device-1", sourcesSetPath).args,
      isDefault: false,
      seeded: false,
      steps: [
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: simctl("shutdown", driverData.udid) },
      ],
    },
  ])(
    "a create or clone that answers after its limit deletes the simulator it names in its own set ($call)",
    async ({ act, deleteArgs, hung, isDefault, seeded, steps }) => {
      const devicesDir = join(coreSimulatorRoot, "Devices");
      const lateUdid = "00000000-0000-0000-0000-0000000000c1";
      const list = isDefault
        ? { args: ["simctl", "list", "-j", "devicetypes", "runtimes"], command: "xcrun" }
        : listInvocation;
      const scripted = new ScriptedProcessRunner([
        { match: list, result: { code: 0, stderr: "", stdout: listFixture } },
        ...steps,
        { match: { args: deleteArgs(lateUdid), command: "xcrun" } },
      ]);
      if (!isDefault) scopedRunners.push(scripted);
      let answer: ((result: ProcessResult) => void) | undefined;
      const runner: ProcessRunner = {
        run: scripted.run.bind(scripted),
        spawnStreaming: scripted.spawnStreaming.bind(scripted),
        spawn(
          command: string,
          args: readonly string[],
          options?: ProcessRunOptions,
        ): ProcessHandle {
          if (args.join(" ") !== hung.join(" ")) {
            return scripted.spawn(command, args, options);
          }
          scripted.calls.push({ args: [...args], command, options: options ?? {} });
          // why: `simctl clone` asks CoreSimulator's service for the copy; a signal ends only the
          // `simctl` process, so the copy still finishes, and it prints the UDID only if it is alive.
          const result = new Promise<ProcessResult>((resolve) => {
            answer = resolve;
          });
          const empty = (async function* () {})();
          return {
            kill() {
              answer?.({ code: null, stderr: "", stdout: "" });
            },
            pid: 99,
            stderr: empty,
            stdout: empty,
            unref() {},
            wait: () => result,
          };
        },
      };
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await plantSeedClone(filesystem, isDefault ? unownedSourcesSet : sourcesSetPath);
      const clock = new FakeClock();
      const driver = await IosSimctlDriver.create({
        database: seeded ? await seededDatabase() : await memorySourceDatabase(),
        clock,
        ...(isDefault ? { coreSimulatorRoot } : {}),
        driverConfig: isDefault ? { deviceSet: "default" } : { deviceRoot },
        filesystem,
        idGenerator: { generate: () => "device-1" },
        instanceId,
        processRunner: runner,
        simlockHome: "/home/.simlock",
      });
      await driver.resolveSpec({ model: "iPhone 16", osVersion: "26.5", platform: "ios" });

      const call = act(driver).catch((error: unknown) => error);
      await vi.waitFor(() => expect(answer).toBeDefined());
      clock.advance(30_000);
      const failure = await call;
      await filesystem.mkdirp(`${devicesDir}/${lateUdid}/data`);
      answer?.({ code: 0, stderr: "", stdout: `${lateUdid}\n` });
      for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();

      expect(failure).toBeInstanceOf(DriverCrashError);
      expect((failure as Error).message).toMatch(/timed out after 30000ms$/);
      expect(
        scripted.calls.filter((entry) => entry.args.includes("delete")).map((entry) => entry.args),
      ).toEqual([deleteArgs(lateUdid)]);
    },
  );
});

/** why: Records the mode each `mkdirp` was asked for, because `MemoryFilesystem` creates every directory owner-only by default and so cannot show a caller that left the mode out. */
class ModeRecordingFilesystem extends MemoryFilesystem {
  readonly mkdirpModes = new Map<string, number | undefined>();

  override async mkdirp(
    path: string,
    options?: Parameters<MemoryFilesystem["mkdirp"]>[1],
  ): Promise<void> {
    this.mkdirpModes.set(path, options?.mode);
    await super.mkdirp(path, options);
  }
}
