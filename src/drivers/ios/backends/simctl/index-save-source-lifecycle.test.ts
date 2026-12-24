import { iosDriverOver } from "../../test-driver.js";
import { join } from "node:path";

import { afterEach, expect, describe, it } from "vitest";
import { BootTimeoutError, DriverCrashError } from "../../../../driver-api/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { recorded } from "../../../test-recordings.js";

import { appDatabaseBytes, memorySourceDatabase, plantBytes } from "../../testing.js";
import {
  deviceRoot,
  sourcesSetPath,
  driverData,
  simctl,
  plantManagedDevice,
  overridesFolder,
  overridesPath,
  recordPath,
  overridesPlist,
  FaultyFilesystem,
  instanceId,
  overridesRoot,
  flushMicrotasks221,
  simctlArgs,
  waitForCalls,
} from "../../test-slim.js";
import {
  RecordingLogger,
  UNSCOPED_LEGACY_CALLS,
  createDriver,
  deviceListResponse,
  legacyUdid,
  listDevicesInvocation,
  listFixture,
  listInvocation,
  logsRoot,
  plantSeedClone,
  prepareFull,
  scopedRunners,
  seedUdid,
  seededDatabase,
  sourcesSimctl,
  spec,
  copyCreate,
} from "../../test-index.js";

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

describe("iOS simulators", () => {
  describe("saveSource", () => {
    const cloneUdid = "00000000-0000-0000-0000-0000000000bb";
    const baselineName = "simlock-baseline-device-1";
    const device = {
      address: driverData.udid,
      deviceId: driverData.udid,
      driverData: { ...driverData, lineage: ["AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB"] },
      physical: false,
    } as const;
    const cloneInvocation = simctl("clone", driverData.udid, baselineName, sourcesSetPath);

    it("keeps the app database of the baseline's simulator and records it when it holds a lineage UDID, and saves a baseline whose simulator has none", async () => {
      const csstore = "data/var/db/lsd/com.apple.LaunchServices-33554481-v2.csstore";
      const body = Buffer.from(`/Devices/${driverData.udid.toUpperCase()}/data`, "latin1");
      const cases = [
        { name: "a database", bytes: appDatabaseBytes(body), kept: true },
        { name: "no database", bytes: undefined, kept: false },
      ];
      for (const attempt of cases) {
        const database = await memorySourceDatabase();
        const filesystem = new MemoryFilesystem();
        await plantManagedDevice(filesystem);
        await filesystem.mkdirp(`${sourcesSetPath}/${cloneUdid}/data`);
        if (attempt.bytes !== undefined) {
          await plantBytes(filesystem, `${sourcesSetPath}/${cloneUdid}/${csstore}`, attempt.bytes);
        }
        const runner = new ScriptedProcessRunner([
          { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
          { match: simctl("shutdown", driverData.udid) },
          { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${cloneUdid}\n` } },
        ]);
        const driver = await createDriver(runner, new FakeClock(), filesystem, database);

        await expect(driver.saveSource(device), attempt.name).resolves.toMatchObject({
          sourceId: "device-1",
        });

        expect(
          await filesystem.exists(`${sourcesSetPath}/${cloneUdid}/${csstore}`),
          attempt.name,
        ).toBe(attempt.kept);
        expect(
          database.prepare("SELECT relative_path, kind FROM ios_source_files").all(),
          attempt.name,
        ).toEqual(attempt.kept ? [{ kind: "file", relative_path: csstore }] : []);
      }
    });

    it("keeps a shut-down copy of the device in the sources set as a ready baseline source with its disabled.plist, and a failing clone keeps no row", async () => {
      const database = await memorySourceDatabase();
      const rowsAtShutdown: unknown[] = [];
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await filesystem.mkdirp(overridesFolder(driverData.udid));
      await filesystem.writeFileAtomic(
        overridesPath(driverData.udid),
        overridesPlist({ "a.b": true }),
      );
      await filesystem.mkdirp(`${sourcesSetPath}/${cloneUdid}/data`);
      await filesystem.writeFileAtomic(`${sourcesSetPath}/${cloneUdid}/data/state`, "12345");
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        {
          match: simctl("shutdown", driverData.udid),
          onSpawn: () => {
            rowsAtShutdown.push(
              ...database.prepare("SELECT kind, state, udid FROM ios_source_data").all(),
            );
          },
        },
        { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${cloneUdid}\n` } },
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      ]);
      const driver = await createDriver(runner, new FakeClock(), filesystem, database);

      await expect(driver.saveSource(device)).resolves.toEqual({
        sizeBytes: 5,
        sourceId: "device-1",
      });

      expect(rowsAtShutdown, "the source's row is making before the device shuts down").toEqual([
        { kind: "baseline", state: "making", udid: null },
      ]);
      expect(runner.calls).toEqual([
        { ...listInvocation, options: {} },
        { ...simctl("shutdown", driverData.udid), options: {} },
        { ...cloneInvocation, options: {} },
      ]);
      expect(await filesystem.readFile(overridesPath(cloneUdid))).toBe(
        overridesPlist({ "a.b": true }),
      );
      await expect(driver.listSources()).resolves.toEqual([
        {
          id: "device-1",
          kind: "baseline",
          model: "iPhone 16",
          osVersion: "26.5",
          sizeBytes: 5,
        },
      ]);

      const failingRunner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: simctl("shutdown", driverData.udid) },
        {
          match: cloneInvocation,
          result: { code: 1, stderr: "No space left on device", stdout: "" },
        },
      ]);
      const emptyDatabase = await memorySourceDatabase();
      const failing = await createDriver(failingRunner, new FakeClock(), filesystem, emptyDatabase);
      await expect(failing.saveSource(device)).rejects.toMatchObject({
        message: expect.stringContaining("No space left on device"),
      });
      expect(emptyDatabase.prepare("SELECT source_id FROM ios_source_data").all()).toEqual([]);

      const stuckRunner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        {
          match: simctl("shutdown", driverData.udid),
          result: { code: 1, stderr: "Unable to shut down device", stdout: "" },
        },
      ]);
      const stuckDatabase = await memorySourceDatabase();
      const stuck = await createDriver(stuckRunner, new FakeClock(), filesystem, stuckDatabase);
      await expect(stuck.saveSource(device)).rejects.toMatchObject({
        message: expect.stringContaining("Unable to shut down device"),
      });
      expect(stuckRunner.calls.map((call) => call.args[1])).not.toContain("clone");
      expect(stuckDatabase.prepare("SELECT source_id FROM ios_source_data").all()).toEqual([]);

      const lateRunner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: simctl("shutdown", driverData.udid) },
        { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${cloneUdid}\n` } },
        { match: sourcesSimctl("shutdown", cloneUdid) },
        { match: sourcesSimctl("delete", cloneUdid) },
      ]);
      const lateDatabase = await memorySourceDatabase();
      lateDatabase.exec(
        "CREATE TRIGGER refuse_update BEFORE UPDATE ON ios_source_data BEGIN SELECT RAISE(ABORT, 'source row locked'); END",
      );
      const late = await createDriver(lateRunner, new FakeClock(), filesystem, lateDatabase);
      await expect(late.saveSource(device)).rejects.toMatchObject({
        message: expect.stringContaining("source row locked"),
      });
      expect(
        lateRunner.calls.slice(3).map((call) => call.args.at(-2)),
        "the clone made before the failure is shut down and deleted from the sources set",
      ).toEqual(["shutdown", "delete"]);
      expect(lateDatabase.prepare("SELECT source_id FROM ios_source_data").all()).toEqual([]);

      const stuckDeleteRunner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: simctl("shutdown", driverData.udid) },
        { match: cloneInvocation, result: { code: 0, stderr: "", stdout: `${cloneUdid}\n` } },
        { match: sourcesSimctl("shutdown", cloneUdid) },
        {
          match: sourcesSimctl("delete", cloneUdid),
          result: { code: 1, stderr: "Unable to delete device", stdout: "" },
        },
      ]);
      const stuckDeleteDatabase = await memorySourceDatabase();
      stuckDeleteDatabase.exec(
        "CREATE TRIGGER refuse_update BEFORE UPDATE ON ios_source_data BEGIN SELECT RAISE(ABORT, 'source row locked'); END",
      );
      const logger = new RecordingLogger();
      const stuckDelete = await createDriver(
        stuckDeleteRunner,
        new FakeClock(),
        filesystem,
        stuckDeleteDatabase,
        logger,
      );
      await expect(stuckDelete.saveSource(device)).rejects.toMatchObject({
        message: expect.stringContaining("source row locked"),
      });
      expect(logger.warnings, "a clone that could not be deleted is logged with its UDID").toEqual([
        expect.stringMatching(new RegExp(`${cloneUdid}.*Unable to delete device`)),
      ]);
    });
  });

  it.each([
    {
      name: "copies the seed's disabled.plist and its record of named services to the new simulator",
      seedHas: true,
      failing: undefined,
    },
    { name: "copies nothing when the seed has none", seedHas: false, failing: undefined },
    {
      name: "logs a warning and goes on when the copy fails",
      seedHas: true,
      failing: "copyFile" as const,
    },
  ])("a provision $name", async ({ seedHas, failing }) => {
    const filesystem = new FaultyFilesystem();
    await plantManagedDevice(filesystem);
    if (seedHas) {
      await filesystem.mkdirp(overridesFolder(seedUdid));
      await filesystem.writeFileAtomic(overridesPath(seedUdid), overridesPlist({ "a.b": true }));
      await filesystem.writeFileAtomic(recordPath(seedUdid), '["a.b"]');
    }
    await plantSeedClone(filesystem);
    filesystem.failing = failing;
    const runner = new ScriptedProcessRunner([
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      {
        match: copyCreate(),
        result: { code: 0, stderr: "", stdout: `${driverData.udid}\n` },
      },
    ]);
    const logger = new RecordingLogger();
    const driver = await iosDriverOver({
      database: await seededDatabase(),
      clock: new FakeClock(),
      driverConfig: { deviceRoot },
      filesystem,
      idGenerator: { generate: () => "device-1" },
      instanceId,
      launchdOverridesRoot: overridesRoot,
      logger,
      processRunner: runner,
      simlockHome: "/home/.simlock",
    });
    scopedRunners.push(runner);
    await driver.resolveSpec({ model: "iPhone 16", osVersion: "26.5", platform: "ios" });

    await expect(driver.provision(spec)).resolves.toMatchObject({ deviceId: driverData.udid });

    const copied = failing === undefined && seedHas;
    expect(await filesystem.exists(overridesPath(driverData.udid))).toBe(copied);
    expect(await filesystem.exists(recordPath(driverData.udid))).toBe(copied);
    if (copied) {
      expect(await filesystem.readFile(recordPath(driverData.udid))).toBe('["a.b"]');
      expect(await filesystem.readFile(overridesPath(driverData.udid))).toBe(
        overridesPlist({ "a.b": true }),
      );
    }
    expect(logger.warnings).toEqual(
      failing === undefined
        ? []
        : [
            `could not copy the launchd overrides of seed ${seedUdid} to ${driverData.udid}: disk full`,
          ],
    );
  });

  it("keeps no copy of a slim spec's mode in driver data", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: listInvocation,
        result: { code: 0, stderr: "", stdout: listFixture },
      },
      {
        match: copyCreate(),
        result: { code: 0, stderr: "", stdout: `${driverData.udid}\n` },
      },
      {
        match: listDevicesInvocation,
        result: { code: 0, stderr: "", stdout: deviceListResponse("Shutdown") },
      },
    ]);
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    const driver = await createDriver(runner, new FakeClock(), filesystem, await seededDatabase());
    await driver.resolveSpec({
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    });

    await expect(driver.provision({ ...spec, mode: "slim" })).resolves.toEqual({
      backend: "simctl",
      address: driverData.udid,
      deviceId: driverData.udid,
      driverData: { ...driverData, lineage: [] },
    });
  });

  it("surfaces simctl failures with stderr", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: listInvocation,
        result: { code: 0, stderr: "", stdout: listFixture },
      },
      {
        match: copyCreate(),
        result: { code: 1, stderr: "Invalid runtime", stdout: "" },
      },
    ]);
    const driver = await createDriver(runner, new FakeClock(), undefined, await seededDatabase());
    await driver.resolveSpec({
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    });

    await expect(driver.provision(spec)).rejects.toEqual(
      expect.objectContaining({
        message: expect.stringContaining("Invalid runtime"),
        name: "DriverCrashError",
      }),
    );
  });

  it("boots then checks bootstatus and installer readiness with bounded commands", async () => {
    const runner = new ScriptedProcessRunner([
      { match: simctl("rename", driverData.udid, driverData.name) },
      { match: simctl("boot", driverData.udid) },
      { match: simctl("bootstatus", driverData.udid, "-b") },
      { match: simctl("listapps", driverData.udid) },
    ]);
    const driver = await createDriver(runner);

    await expect(
      driver.makeReady(
        { address: driverData.udid, deviceId: driverData.udid, driverData },
        prepareFull,
      ),
    ).resolves.toEqual({
      backend: "simctl",
      address: driverData.udid,
      deviceId: driverData.udid,
      driverData,
      // why: Slim mode is off, so this boot slimmed nothing: the device is full.
      mode: "full",
    });
    expect(runner.calls).toEqual([
      { ...simctl("rename", driverData.udid, driverData.name), options: {} },
      { ...simctl("boot", driverData.udid), options: {} },
      { ...simctl("bootstatus", driverData.udid, "-b"), options: {} },
      { ...simctl("listapps", driverData.udid), options: {} },
    ]);
  });

  it.each([false, true])(
    "keeps makeReady pending until an installer probe succeeds after a failure (hung: %s)",
    async (hangs) => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: simctl("rename", driverData.udid, driverData.name) },
        { match: simctl("boot", driverData.udid) },
        { match: simctl("bootstatus", driverData.udid, "-b") },
        {
          match: simctl("listapps", driverData.udid),
          result: { code: 2, stderr: "installer starting", stdout: "" },
          hangs,
        },
        { match: simctl("listapps", driverData.udid) },
      ]);
      const driver = await createDriver(runner, clock);
      const ready = driver.makeReady(
        { address: driverData.udid, deviceId: driverData.udid, driverData },
        prepareFull,
      );
      const state = promiseState(ready);
      await flushMicrotasks221();
      expect(state.state).toBe("pending");
      expect(runner.calls.at(-1)?.args).toEqual(simctlArgs("listapps", driverData.udid));
      if (hangs) {
        clock.advance(30_000);
        await flushMicrotasks221();
        expect(state.state).toBe("pending");
      }
      clock.advance(1_000);
      await flushMicrotasks221();
      expect(state.state).toBe("fulfilled");
      expect((await ready).deviceId).toBe(driverData.udid);
    },
  );

  it.each([false, true])(
    "shares the bootstatus deadline with a %s-hanging installer probe and shuts down on expiry",
    async (hangs) => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: simctl("rename", driverData.udid, driverData.name) },
        { match: simctl("boot", driverData.udid) },
        {
          match: simctl("bootstatus", driverData.udid, "-b"),
          onSpawn: () => clock.advance(299_500),
        },
        {
          match: simctl("listapps", driverData.udid),
          hangs,
          result: { code: 2, stderr: "installer starting", stdout: "" },
        },
        { match: simctl("shutdown", driverData.udid) },
      ]);
      const driver = await createDriver(runner, clock);
      const ready = driver.makeReady(
        { address: driverData.udid, deviceId: driverData.udid, driverData },
        prepareFull,
      );
      const state = promiseState(ready);
      await flushMicrotasks221();
      expect(state.state).toBe("pending");
      expect(runner.calls.at(-1)).toEqual({
        ...simctl("listapps", driverData.udid),
        options: {},
      });
      clock.advance(499);
      await flushMicrotasks221();
      expect(state.state).toBe("pending");
      clock.advance(1);
      await flushMicrotasks221();
      expect(state.state).toBe("rejected");
      await expect(ready).rejects.toBeInstanceOf(BootTimeoutError);
      expect(runner.calls.at(-1)?.args).toEqual(simctlArgs("shutdown", driverData.udid));
    },
  );

  it.each(["bootstatus", "listapps"])(
    "rejects readiness when a successful %s consumes the remaining budget",
    async (slowCommand) => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        { match: simctl("rename", driverData.udid, driverData.name) },
        { match: simctl("boot", driverData.udid) },
        {
          match: simctl("bootstatus", driverData.udid, "-b"),
          onSpawn: () => {
            if (slowCommand === "bootstatus") clock.advance(300_000);
          },
        },
        ...(slowCommand === "listapps"
          ? [{ match: simctl("listapps", driverData.udid), onSpawn: () => clock.advance(300_000) }]
          : []),
        { match: simctl("shutdown", driverData.udid) },
      ]);
      const driver = await createDriver(runner, clock);
      await expect(
        driver.makeReady(
          { address: driverData.udid, deviceId: driverData.udid, driverData },
          prepareFull,
        ),
      ).rejects.toBeInstanceOf(BootTimeoutError);
      expect(runner.calls.map((call) => call.args)).toEqual([
        simctlArgs("rename", driverData.udid, driverData.name),
        simctlArgs("boot", driverData.udid),
        simctlArgs("bootstatus", driverData.udid, "-b"),
        ...(slowCommand === "listapps" ? [simctlArgs("listapps", driverData.udid)] : []),
        simctlArgs("shutdown", driverData.udid),
      ]);
    },
  );

  it("times out bootstatus and issues a best-effort shutdown", async () => {
    const clock = new FakeClock();
    const runner = new ScriptedProcessRunner([
      { match: simctl("rename", driverData.udid, driverData.name) },
      { match: simctl("boot", driverData.udid) },
      { hangs: true, match: simctl("bootstatus", driverData.udid, "-b") },
      { match: simctl("shutdown", driverData.udid) },
    ]);
    const driver = await createDriver(runner, clock);
    const ready = driver.makeReady(
      { address: driverData.udid, deviceId: driverData.udid, driverData },
      prepareFull,
    );
    // why: Handled up front so a failure below reports itself rather than surfacing as an
    // unhandled rejection in whichever test happens to run next.
    void ready.catch(() => undefined);

    await waitForCalls(runner, 3);
    clock.advance(300_000);

    await expect(ready).rejects.toBeInstanceOf(BootTimeoutError);
    expect(runner.calls.map((call) => call.args)).toEqual([
      simctlArgs("rename", driverData.udid, driverData.name),
      simctlArgs("boot", driverData.udid),
      simctlArgs("bootstatus", driverData.udid, "-b"),
      simctlArgs("shutdown", driverData.udid),
    ]);
  });

  it("throws virtual devices are not reclaimed for a simulator, from reclaim and reclaimStrategy", async () => {
    const runner = new ScriptedProcessRunner([]);
    const driver = await createDriver(runner);
    const simulator = { address: driverData.udid, deviceId: driverData.udid, driverData };

    await expect(driver.reclaim(simulator, { clean: "full" })).rejects.toThrow(
      "virtual devices are not reclaimed",
    );
    expect(() => driver.reclaimStrategy(simulator, { clean: "standard" })).toThrow(
      "virtual devices are not reclaimed",
    );
    expect(runner.calls).toEqual([]);
  });

  it("shuts down before deleting and uses benchmark estimates", async () => {
    const runner = new ScriptedProcessRunner([
      { match: simctl("shutdown", driverData.udid) },
      { match: simctl("delete", driverData.udid) },
    ]);
    const driver = await createDriver(runner);

    await driver.destroy({
      address: driverData.udid,
      deviceId: driverData.udid,
      driverData,
    });

    expect(runner.calls.map((call) => call.args)).toEqual([
      simctlArgs("shutdown", driverData.udid),
      simctlArgs("delete", driverData.udid),
    ]);
    expect(driver.estimate({ operation: "provision" }, spec)).toBe(500);
    expect(driver.estimate({ operation: "boot" }, spec)).toBe(60_000);
  });

  it("shuts down an already deleted simulator successfully", async () => {
    const udid = "00000000-0000-0000-0000-00000000DEAD";
    const runner = new ScriptedProcessRunner([
      {
        match: simctl("shutdown", udid),
        result: recorded("xcrun", ["simctl", "--set", "<root>", "shutdown", udid], "27.2-27B52"),
      },
    ]);
    const driver = await createDriver(runner, new FakeClock());

    await expect(
      driver.shutdown({ address: udid, deviceId: udid, driverData: { ...driverData, udid } }),
    ).resolves.toBeUndefined();
  });

  it("destroy still runs simctl delete after a simctl shutdown that times out, and succeeds when the delete does", async () => {
    const runner = new ScriptedProcessRunner([
      { hangs: true, match: simctl("shutdown", driverData.udid) },
      { match: simctl("delete", driverData.udid) },
    ]);
    const clock = new FakeClock();
    const driver = await createDriver(runner, clock);

    const destroyed = driver
      .destroy({ address: driverData.udid, deviceId: driverData.udid, driverData })
      .then(
        () => "deleted",
        (error: unknown) => (error as Error).message,
      );
    await waitForCalls(runner, 1);
    clock.advance(30_000);

    expect(await destroyed).toBe("deleted");
    expect(runner.calls.map((call) => call.args)).toEqual([
      simctlArgs("shutdown", driverData.udid),
      simctlArgs("delete", driverData.udid),
    ]);
  });

  it.each([
    {
      name: "removal succeeds",
      method: "destroy" as const,
      failing: undefined,
      deleteCode: 0,
      deleteStderr: "",
      resolves: true,
    },
    {
      name: "rm throws, which is logged and does not fail the destroy",
      method: "destroy" as const,
      failing: "rm" as const,
      deleteCode: 0,
      deleteStderr: "",
      resolves: true,
    },
    {
      name: "simctl delete fails, so both folders are kept and the error thrown",
      method: "destroy" as const,
      failing: undefined,
      deleteCode: 1,
      deleteStderr: "no",
      resolves: false,
    },
    {
      name: "simctl delete answers Invalid device for a simulator already gone, so the destroy succeeds",
      method: "destroy" as const,
      failing: undefined,
      deleteCode: 148,
      deleteStderr: `Invalid device: ${driverData.udid}\n`,
      resolves: true,
    },
    {
      name: "destroyLegacy removes them too",
      method: "destroyLegacy" as const,
      failing: undefined,
      deleteCode: 0,
      deleteStderr: "",
      resolves: true,
    },
  ])(
    "removes the overrides folder and the CoreSimulator log folder of a destroyed simulator after simctl delete: $name",
    async ({ method, failing, deleteCode, deleteStderr, resolves }) => {
      const udid = method === "destroy" ? driverData.udid : legacyUdid;
      const args = (verb: string) =>
        method === "destroy" ? simctlArgs(verb, udid) : ["simctl", verb, udid];
      const runner = new ScriptedProcessRunner([
        { match: { args: args("shutdown"), command: "xcrun" } },
        {
          match: { args: args("delete"), command: "xcrun" },
          result: { code: deleteCode, stderr: deleteStderr, stdout: "" },
        },
      ]);
      const filesystem = new FaultyFilesystem();
      await filesystem.mkdirp(overridesFolder(udid));
      await filesystem.writeFileAtomic(overridesPath(udid), "x");
      await filesystem.mkdirp(overridesFolder("other-udid"));
      await filesystem.mkdirp(join(logsRoot, udid));
      await filesystem.writeFileAtomic(join(logsRoot, udid, "system.log"), "x");
      await filesystem.mkdirp(join(logsRoot, "other-udid"));
      filesystem.failing = failing;
      const logger = new RecordingLogger();
      scopedRunners.push(runner);
      const driver = await iosDriverOver({
        database: await memorySourceDatabase(),
        clock: new FakeClock(),
        driverConfig: { deviceRoot },
        filesystem,
        idGenerator: { generate: () => "device-1" },
        instanceId,
        launchdOverridesRoot: overridesRoot,
        logger,
        logsRoot,
        processRunner: runner,
        simlockHome: "/home/.simlock",
      });
      const device = { address: udid, deviceId: udid, driverData: { ...driverData, udid } };

      const destroyed = driver[method](device);

      if (resolves) {
        await expect(destroyed).resolves.toBeUndefined();
      } else {
        await expect(destroyed).rejects.toBeInstanceOf(DriverCrashError);
      }
      const removed = resolves && failing === undefined;
      expect(await filesystem.exists(overridesFolder(udid))).toBe(!removed);
      expect(await filesystem.exists(overridesFolder("other-udid"))).toBe(true);
      expect(await filesystem.exists(join(logsRoot, udid)), "its log folder exists").toBe(!removed);
      expect(await filesystem.exists(join(logsRoot, "other-udid"))).toBe(true);
      expect([...logger.warnings].sort()).toEqual(
        failing === undefined
          ? []
          : [
              `could not delete log folder ${join(logsRoot, udid)}: disk full`,
              `could not remove the launchd overrides folder of ${udid}: disk full`,
            ],
      );
    },
  );
});
