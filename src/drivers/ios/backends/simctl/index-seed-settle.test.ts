import { iosDriverOver } from "../../test-driver.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BootTimeoutError, DriverCrashError, type Driver } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { FakeProcessTable, type ProcessEntry } from "../../../../ports/supervision/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import type { ProcessResult } from "../../../../ports/process/index.js";
import type { SqliteDatabase } from "../../../../ports/storage/index.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import {
  appDatabaseBytes,
  plantBytes,
  plantReadySeed,
  plantSource,
  memorySourceDatabase,
} from "../../testing.js";

import { jail, platformCalls, plantJailFiles, sandboxedConfig } from "../../test-jail.js";
import {
  deviceHubDisable,
  deviceHubEdit,
  deviceRoot,
  driverData,
  instanceId,
  plantManagedDevice,
  simctl,
  sourcesSetPath,
  waitForCalls,
} from "../../test-slim.js";
import {
  createDriver,
  LaunchctlRunner,
  launchctlList,
  listFixture,
  listInvocation,
  logsRoot,
  plantLaunchServices,
  RecordingLogger,
  seedUdid,
  sourcesSimctl,
  spec,
  copyCreate,
} from "../../test-index.js";

const sourcesSet = sourcesSetPath;
const simlockHome = resolve("/home/.simlock");
const coreSimulatorRoot = resolve("/CoreSim");
const lineageUdid = "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB";
const copyUdid = "00000000-0000-0000-0000-0000000000cc";
const settledUdid = "00000000-0000-0000-0000-0000000000dd";
const otherUdid = "00000000-0000-0000-0000-0000000000ee";
const csstore = "data/var/db/lsd/com.apple.LaunchServices-33554481-v2.csstore";
const quickSourceId = `planted-${seedUdid}-${driverData.runtimeId}`;

/** why: the running launchd jobs of an iOS 27.2 copy recorded every ~5 s for 7 minutes after ready, as the jobs each reading started and stopped. */
const recordedJobs = JSON.parse(
  readFileSync(new URL("./fixtures/launchctl-running-labels.json", import.meta.url), "utf8"),
) as readonly {
  readonly secondsAfterReady: number;
  readonly started: readonly string[];
  readonly stopped: readonly string[];
}[];

/** why: replays the recording: a listing at a time answers the last reading taken by then, and one before the first reading answers the first, since a ready simulator already runs jobs. */
function recordedListing(nowMs: number): ProcessResult {
  const running = new Set<string>();
  for (const [index, reading] of recordedJobs.entries()) {
    if (index > 0 && reading.secondsAfterReady * 1_000 > nowMs) break;
    for (const label of reading.started) running.add(label);
    for (const label of reading.stopped) running.delete(label);
  }
  return { code: 0, stderr: "", stdout: launchctlList([...running]) };
}

/** why: a launchd_sim as `ps` prints it: the program, then the bootstrap file inside the simulator's own folder, spelled as the driver's `join` spells it so the Windows runner matches it too. */
function launchd(world: World, pid: number, udid: string): ProcessEntry {
  return {
    command: `/Runtimes/iOS.simruntime/usr/libexec/launchd_sim ${join(world.devicesDir, udid)}/data/var/run/launchd_bootstrap.plist`,
    cpuSeconds: 1,
    pid,
    ppid: 1,
  };
}

/** why: the fake clock never moves by itself; the poll waits on a timer, so the test steps it until the settle ends. */
async function runToEnd<T>(
  settle: Promise<T>,
  clock: FakeClock,
  table: FakeProcessTable,
  processes: (nowMs: number) => readonly ProcessEntry[],
  ends: "fulfilled" | "rejected" = "fulfilled",
  readsFail = false,
): Promise<void> {
  const state = promiseState(settle);
  for (let step = 0; step < 600 && state.state === "pending"; step += 1) {
    table.set(processes(clock.now()));
    if (readsFail) table.failNext(new Error("ps unavailable"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (state.state === "pending") clock.advance(2_000);
  }
  // why: a settle that rejects when it should end well names its error in the failure, not only the state.
  const reached =
    state.state === "rejected" && ends === "fulfilled"
      ? await settle.then(
          () => state.state,
          (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
        )
      : state.state;
  expect(reached, "the settle ended within 20 simulated minutes").toBe(ends);
}

function selectRows(database: SqliteDatabase): unknown[] {
  return database
    .prepare(
      "SELECT source_id, state, settled, lease_count, settle_of, udid, lineage FROM ios_source_data ORDER BY source_id",
    )
    .all();
}

interface World {
  readonly label: string;
  readonly config: Record<string, string>;
  readonly devicesDir: string;
  readonly sourcesSet: string;
  readonly isDefault: boolean;
}

const simlockWorld: World = {
  config: { deviceRoot },
  devicesDir: deviceRoot,
  isDefault: false,
  label: "simlock set",
  sourcesSet,
};

const defaultWorld: World = {
  config: { deviceSet: "default" },
  devicesDir: join(coreSimulatorRoot, "Devices"),
  isDefault: true,
  label: "default set",
  sourcesSet: join(simlockHome, "devices", "ios-sources"),
};

function simctlIn(world: World, set: string | undefined, ...args: readonly string[]) {
  const scoped = set ?? (world.isDefault ? undefined : world.devicesDir);
  return {
    args: scoped === undefined ? ["simctl", ...args] : ["simctl", "--set", scoped, ...args],
    command: "xcrun",
  };
}

interface SettleCase {
  readonly name: string;
  readonly world: World;
  /** why: the copy's own CPU by time; the other simulator's is always busy. */
  readonly copyCpu: (nowMs: number) => number;
  readonly reason: "idle" | "cap";
  readonly settledAfterMs: number;
  /** why: every read of the process table fails, so nothing is ever observed. */
  readonly readsFail?: boolean;
  readonly slowReads?: boolean;
  /** why: the settle's copy holds no app database to keep. */
  readonly noDatabase?: boolean;
  /** why: what `launchctl list` in the copy answers by time; the same running jobs when a case says nothing. */
  readonly launchctl?: (nowMs: number) => ProcessResult;
  /** why: the one warning the case logs. */
  readonly warns?: string;
  /** why: the worker has `ios.sandbox` on: a settle's copy still boots with no jail key and no check (ADR 0103 section 1). */
  readonly sandboxed?: true;
}

const quiet = () => 3;
function quietCase(name: string): Omit<SettleCase, "world"> {
  return { copyCpu: quiet, name, reason: "idle", settledAfterMs: 30_000 };
}
const settleCases: readonly SettleCase[] = [
  {
    copyCpu: quiet,
    name: "no new launchd job and under 0.15 cores for the 30 s since the first reading: idle at 30 s",
    reason: "idle",
    settledAfterMs: 30_000,
    world: simlockWorld,
  },
  {
    ...quietCase("idle at 30 s, the copy marked and its clipboard sync off"),
    world: defaultWorld,
  },
  {
    ...quietCase("idle at 30 s on a sandboxed worker: the copy boots with no jail key"),
    sandboxed: true,
    world: simlockWorld,
  },
  {
    copyCpu: (nowMs) => (Math.min(nowMs, 100_000) / 1_000) * 8,
    name: "8 cores until 100 s: idle once the 30 s after it used under 0.15 cores",
    reason: "idle",
    settledAfterMs: 130_000,
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    launchctl: recordedListing,
    name: "the recorded iOS 27.2 jobs, the last new one at 90 s, a listing's own job and a job that stops and starts again ignored: idle 30 s after it",
    reason: "idle",
    settledAfterMs: 120_000,
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    launchctl: (nowMs) => ({
      code: 0,
      stderr: "",
      stdout:
        nowMs < 20_000
          ? launchctlList(["com.apple.SpringBoard"], ["com.apple.healthd"])
          : launchctlList(["com.apple.SpringBoard", "com.apple.healthd"]),
    }),
    name: "a job listed with no pid is not running: it counts as new when the listing at 24 s shows it started",
    reason: "idle",
    settledAfterMs: 54_000,
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    launchctl: () => ({ code: 1, stderr: "launchctl: no such process", stdout: "" }),
    name: "every launchctl listing fails: no reading, logged once, and the cap ends the wait",
    reason: "cap",
    settledAfterMs: 900_000,
    warns: "could not list a settling copy's launchd jobs: exit 1: launchctl: no such process",
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    launchctl: () => ({ code: 0, stderr: "", stdout: launchctlList([], ["com.apple.healthd"]) }),
    name: "every launchctl listing names no running job: no reading, logged once, and the cap ends the wait",
    reason: "cap",
    settledAfterMs: 900_000,
    warns: "could not list a settling copy's launchd jobs: no running job listed",
    world: simlockWorld,
  },
  {
    copyCpu: (nowMs) => (Math.min(nowMs, 880_000) / 1_000) * 2,
    name: "busy until 880 s, so quiet enough only after the cap: saved at 900 s",
    reason: "cap",
    settledAfterMs: 900_000,
    world: simlockWorld,
  },
  {
    copyCpu: (nowMs) => (nowMs / 1_000) * 2,
    name: "still busy at 900 s: saved all the same",
    reason: "cap",
    settledAfterMs: 900_000,
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    name: "every process-table read fails: skipped, and the 900 s cap still ends the wait",
    reason: "cap",
    readsFail: true,
    noDatabase: true,
    settledAfterMs: 900_000,
    world: simlockWorld,
  },
  {
    copyCpu: quiet,
    name: "every process-table read is slow: none is dated late and taken for a quiet copy, and the 900 s cap ends the wait",
    reason: "cap",
    slowReads: true,
    noDatabase: true,
    settledAfterMs: 900_000,
    world: simlockWorld,
  },
];

/** why: the quick seed's clone brings its database, and the settled seed the copy was saved as holds one, unless the case has none. */
async function plantSettleDatabases(
  filesystem: MemoryFilesystem,
  world: World,
  noDatabase: boolean,
): Promise<Buffer> {
  const databaseBytes = appDatabaseBytes(
    Buffer.from(`/Devices/${copyUdid.toUpperCase()}/data`, "latin1"),
  );
  if (noDatabase) return databaseBytes;
  const copyBytes = appDatabaseBytes(Buffer.from(`/Devices/${lineageUdid}/data`, "latin1"));
  await plantBytes(filesystem, `${world.sourcesSet}/${seedUdid}/${csstore}`, copyBytes);
  await plantBytes(filesystem, `${world.sourcesSet}/${settledUdid}/${csstore}`, databaseBytes);
  return databaseBytes;
}

/** why: one case's world: the quick seed on disk and in the table, the `simctl` calls a settle makes, and what the test reads back from them. */
async function settleWorld({ world, noDatabase, launchctl, sandboxed }: SettleCase) {
  const hub = (command: string) =>
    world.isDefault ? deviceHubEdit(command).map((match) => ({ match })) : [];
  const inSet = (...args: string[]) => simctlIn(world, undefined, ...args);
  const inSources = (...args: string[]) => simctlIn(world, world.sourcesSet, ...args);
  const database = plantReadySeed(await memorySourceDatabase(), {
    deviceTypeId: driverData.deviceTypeId,
    files: noDatabase === true ? [] : [{ kind: "file", relativePath: csstore }],
    lineage: [lineageUdid],
    runtimeId: driverData.runtimeId,
    udid: seedUdid,
  });
  const filesystem = new MemoryFilesystem();
  if (!world.isDefault) await plantManagedDevice(filesystem);
  if (sandboxed === true) await plantJailFiles(filesystem);
  await filesystem.mkdirp(`${world.devicesDir}/${copyUdid}/data`);
  await filesystem.mkdirp(`${world.sourcesSet}/${seedUdid}/data`);
  await filesystem.mkdirp(`${world.sourcesSet}/${settledUdid}/data`);
  await filesystem.writeFileAtomic(`${world.sourcesSet}/${settledUdid}/data/state`, "12345");
  const databaseBytes = await plantSettleDatabases(filesystem, world, noDatabase === true);
  await filesystem.mkdirp(`${logsRoot}/${copyUdid}`);
  const rowsAtBoot: unknown[] = [];
  const rowsAtOldDelete: unknown[] = [];
  const markedAtBoot: Promise<boolean>[] = [];
  const databaseAtBoot: Promise<boolean>[] = [];
  const clock = new FakeClock();
  const runner = new LaunchctlRunner(
    [
      ...(sandboxed === true ? platformCalls() : []),
      {
        match: inSet("create", driverData.name, driverData.deviceTypeId, driverData.runtimeId),
        result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
      },
      ...(world.isDefault ? deviceHubDisable(copyUdid) : []),
      {
        match: inSet("boot", copyUdid),
        onSpawn: () => {
          rowsAtBoot.push(...selectRows(database));
          markedAtBoot.push(filesystem.exists(`${world.devicesDir}/${copyUdid}/simlock-mark.json`));
          databaseAtBoot.push(filesystem.exists(`${world.devicesDir}/${copyUdid}/${csstore}`));
        },
      },
      { match: inSet("bootstatus", copyUdid, "-b") },
      { match: inSet("listapps", copyUdid) },
      { match: inSet("shutdown", copyUdid) },
      {
        match: inSet("clone", copyUdid, "simlock-seed-device-1", world.sourcesSet),
        result: { code: 0, stderr: "", stdout: `${settledUdid}\n` },
      },
      {
        match: inSources("shutdown", seedUdid),
        onSpawn: () => void rowsAtOldDelete.push(...selectRows(database)),
      },
      { match: inSources("delete", seedUdid) },
      { match: inSet("delete", copyUdid) },
      ...hub(`Delete :DevicePreferences:${copyUdid}`),
    ],
    clock,
  );
  if (launchctl !== undefined) runner.launchctl = () => launchctl(clock.now());
  const table = new FakeProcessTable();
  const logger = new RecordingLogger();
  const driver = await iosDriverOver({
    clock,
    ...(sandboxed === true ? { config: sandboxedConfig, jail } : {}),
    coreSimulatorRoot,
    database,
    driverConfig: world.config,
    filesystem,
    idGenerator: { generate: () => "device-1" },
    instanceId,
    logger,
    logsRoot,
    processRunner: runner,
    processTable: table,
    simlockHome,
  });
  return {
    clock,
    database,
    databaseAtBoot,
    databaseBytes,
    driver,
    filesystem,
    logger,
    markedAtBoot,
    rowsAtBoot,
    rowsAtOldDelete,
    runner,
    table,
  };
}

describe("iOS simulators settleSeed", () => {
  it("replaces a quick seed with its settled copy: cloned as a provision clones, booted, read until idle, saved as the new seed, the quick seed deleted in its turn", async () => {
    for (const settleCase of settleCases) {
      const {
        name,
        world,
        copyCpu,
        reason,
        settledAfterMs,
        readsFail,
        slowReads,
        noDatabase,
        warns,
      } = settleCase;
      const {
        clock,
        database,
        databaseAtBoot,
        databaseBytes,
        driver,
        filesystem,
        logger,
        markedAtBoot,
        rowsAtBoot,
        rowsAtOldDelete,
        runner,
        table,
      } = await settleWorld(settleCase);
      table.slow = slowReads === true;
      const settle = driver.settleSeed?.(quickSourceId, { signal: new AbortController().signal });
      expect(settle, "an iOS driver given a process table settles seeds").toBeDefined();
      const offered: Driver = driver;
      expect(offered.settlesSeedsEarly, "an iOS seed keeps the quiet rule").toBeUndefined();

      await runToEnd(
        settle as Promise<unknown>,
        clock,
        table,
        (nowMs) => [
          launchd(world, 100, copyUdid),
          { command: "backboardd", cpuSeconds: copyCpu(nowMs), pid: 101, ppid: 100 },
          { ...launchd(world, 200, otherUdid), cpuSeconds: (nowMs / 1_000) * 4 },
        ],
        "fulfilled",
        readsFail,
      );

      const label = `${world.label}, ${name}`;
      const copyBoot = runner.calls.find((call) => call.args.includes("boot"));
      expect(
        copyBoot?.options.env,
        `${label}: the copy's boot carries no jail key`,
      ).toBeUndefined();
      expect(
        runner.calls
          .map((call) => call.command)
          .filter((command) => command.endsWith("simlock-jail")),
        `${label}: nothing compiles or checks the copy`,
      ).toEqual([]);
      expect(
        logger.warnings.filter((line) => line.includes("launchd jobs")),
        `${label}: a listing that fails is logged once`,
      ).toEqual(warns === undefined ? [] : [warns]);
      expect(
        new Set(runner.listedAt.slice(1).map((at, index) => at - (runner.listedAt[index] ?? 0))),
        `${label}: the jobs are listed on the first read of the tree 5 s after the last listing`,
      ).toEqual(new Set([6_000]));
      await expect(settle, label).resolves.toEqual({
        reason,
        settledAfterMs,
        sizeBytes: 5 + (noDatabase === true ? 0 : databaseBytes.length),
        sourceId: "device-1",
      });
      expect(
        rowsAtBoot,
        `${label}: while the copy boots the quick seed is still the ready seed`,
      ).toEqual([
        {
          lease_count: 0,
          lineage: null,
          settle_of: quickSourceId,
          settled: 0,
          source_id: "device-1",
          state: "making",
          udid: null,
        },
        {
          lease_count: 0,
          lineage: JSON.stringify([lineageUdid]),
          settle_of: null,
          settled: 0,
          source_id: quickSourceId,
          state: "ready",
          udid: seedUdid,
        },
      ]);
      expect(
        rowsAtOldDelete,
        `${label}: the swap is one step: the new seed is ready, the old one retired`,
      ).toEqual([
        {
          lease_count: 0,
          lineage: JSON.stringify([copyUdid.toUpperCase(), lineageUdid]),
          settle_of: null,
          settled: 1,
          source_id: "device-1",
          state: "ready",
          udid: settledUdid,
        },
        {
          lease_count: 0,
          lineage: JSON.stringify([lineageUdid]),
          settle_of: "device-1",
          settled: 0,
          source_id: quickSourceId,
          state: "making",
          udid: seedUdid,
        },
      ]);
      expect(selectRows(database).map((row) => (row as { source_id: string }).source_id)).toEqual([
        "device-1",
      ]);
      expect(
        await Promise.all(markedAtBoot),
        `${label}: the copy is marked before it boots`,
      ).toEqual([true]);
      expect(
        await Promise.all(databaseAtBoot),
        `${label}: the copy boots with the database its seed recorded, when it has one`,
      ).toEqual([noDatabase !== true]);
      expect(
        await filesystem.exists(`${world.sourcesSet}/${settledUdid}/${csstore}`),
        `${label}: the new seed keeps its app database when it has one`,
      ).toBe(noDatabase !== true);
      expect(
        database.prepare("SELECT relative_path, kind FROM ios_source_files").all(),
        `${label}: the new seed records its app database`,
      ).toEqual(noDatabase === true ? [] : [{ kind: "file", relative_path: csstore }]);
      expect(
        await filesystem.exists(`${logsRoot}/${copyUdid}`),
        `${label}: the copy's log folder is deleted`,
      ).toBe(false);
    }
  });

  it("a settle deletes the quick seed only after a clone of it still in flight has ended", async () => {
    const database = plantReadySeed(await memorySourceDatabase(), {
      deviceTypeId: driverData.deviceTypeId,
      lineage: [lineageUdid],
      runtimeId: driverData.runtimeId,
      udid: seedUdid,
    });
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
    await plantLaunchServices(filesystem, `${sourcesSet}/${seedUdid}`);
    await plantLaunchServices(filesystem, `${sourcesSet}/${settledUdid}`);
    const clock = new FakeClock();
    const clockAtOldDelete: number[] = [];
    const cloneSeed = copyCreate();
    const runner = new LaunchctlRunner([
      { match: cloneSeed, result: { code: 0, stderr: "", stdout: `${copyUdid}\n` } },
      { match: simctl("boot", copyUdid) },
      { match: simctl("bootstatus", copyUdid, "-b") },
      { match: simctl("listapps", copyUdid) },
      { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      { hangs: true, match: cloneSeed },
      { match: simctl("shutdown", copyUdid) },
      {
        match: simctl("clone", copyUdid, "simlock-seed-device-1", sourcesSet),
        result: { code: 0, stderr: "", stdout: `${settledUdid}\n` },
      },
      {
        match: sourcesSimctl("shutdown", seedUdid),
        onSpawn: () => void clockAtOldDelete.push(clock.now()),
      },
      { match: sourcesSimctl("delete", seedUdid) },
      { match: simctl("delete", copyUdid) },
    ]);
    const table = new FakeProcessTable();
    const driver = await createDriver(runner, clock, filesystem, database, undefined, undefined, {
      logsRoot,
      processTable: table,
    });
    const settle = driver.settleSeed?.(quickSourceId, { signal: new AbortController().signal });
    let lease: Promise<unknown> = Promise.resolve();

    await runToEnd(settle as Promise<unknown>, clock, table, (nowMs) => {
      // why: ten seconds in, a lease's clone of the quick seed starts, hangs, and is given up at its limit.
      if (nowMs === 10_000) lease = driver.provision(spec).catch(() => undefined);
      return [launchd(simlockWorld, 100, copyUdid)];
    });

    await lease;
    await expect(settle).resolves.toMatchObject({ reason: "idle", settledAfterMs: 30_000 });
    expect(
      clockAtOldDelete,
      "the quick seed was not deleted until the hung clone's process had been killed, 5 min after its 30 s limit",
    ).toEqual([340_000]);
  });

  it("a settle that does not finish, or is asked of a source that is no ready quick seed, throws and leaves the rows and the quick seed as they were, with no copy", async () => {
    class Stopped extends Error {}
    const quick = {
      deviceTypeId: driverData.deviceTypeId,
      lineage: [lineageUdid],
      runtimeId: driverData.runtimeId,
      udid: seedUdid,
    };
    const cloneCopy = {
      match: copyCreate(),
      result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
    };
    const booted = [
      cloneCopy,
      { match: simctl("boot", copyUdid) },
      { match: simctl("bootstatus", copyUdid, "-b") },
      { match: simctl("listapps", copyUdid) },
    ];
    const copyDeleted = [
      { match: simctl("shutdown", copyUdid) },
      { match: simctl("delete", copyUdid) },
    ];
    const cases = [
      {
        name: "the boot times out",
        script: [cloneCopy, { hangs: true, match: simctl("boot", copyUdid) }, ...copyDeleted],
        run: async ({ runner, clock }: Context) => {
          await waitForCalls(runner, 2);
          clock.advance(299_999);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(runner.calls, "the boot still has its last millisecond").toHaveLength(2);
          clock.advance(1);
        },
        rejects: BootTimeoutError,
      },
      {
        name: "it is aborted while the copy is being read",
        script: [...booted, ...copyDeleted],
        run: async ({ runner, clock, controller }: Context) => {
          await waitForCalls(runner, 4);
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(new Stopped("daemon stopping"));
          clock.advance(2_000);
        },
        rejects: Stopped,
      },
      ...[
        { name: "the id names no source", planted: undefined },
        { name: "it is a baseline", planted: { ...quick, kind: "baseline" as const } },
        { name: "it is a seed still being made", planted: { ...quick, state: "making" as const } },
        { name: "it is settled already", planted: { ...quick, settled: true } },
      ].map(({ name, planted }) => ({
        name,
        planted,
        script: [],
        run: async () => {},
        rejects: DriverCrashError,
      })),
    ];
    for (const { name, script, run, rejects, ...rest } of cases) {
      const planted = "planted" in rest ? rest.planted : quick;
      const database = await memorySourceDatabase();
      if (planted !== undefined) plantSource(database, planted);
      const before = selectRows(database);
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await plantLaunchServices(filesystem, `${deviceRoot}/${copyUdid}`);
      await filesystem.mkdirp(`${logsRoot}/${copyUdid}`);
      const runner = new LaunchctlRunner(script);
      const clock = new FakeClock();
      const driver = await createDriver(runner, clock, filesystem, database, undefined, undefined, {
        logsRoot,
        processTable: new FakeProcessTable(),
      });
      const controller = new AbortController();
      const sourceId =
        planted === undefined ? "no-such-source" : `planted-${planted.udid}-${planted.runtimeId}`;
      const settle = driver.settleSeed?.(sourceId, { signal: controller.signal });

      const state = promiseState(settle as Promise<unknown>);
      await run({ runner, clock, controller });
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(state.state, `${name}: the settle ended`).toBe("rejected");
      await expect(settle, name).rejects.toBeInstanceOf(rejects);
      expect(selectRows(database), `${name}: the rows are as they were`).toEqual(before);
      expect(
        runner.calls.map((call) => call.args.join(" ")),
        `${name}: the copy is deleted`,
      ).toEqual(script.map((step) => step.match.args.join(" ")));
      expect(
        await filesystem.exists(`${logsRoot}/${copyUdid}`),
        `${name}: the copy's log folder is deleted`,
      ).toBe(script.length === 0);
    }
  });

  it("a settle that cannot delete a simulator it made keeps a making row naming it, and the next start's sweep deletes it", async () => {
    class Stopped extends Error {}
    const failed = { code: 1, stderr: "busy", stdout: "" };
    const clonedCopy = {
      match: copyCreate(),
      result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
    };
    const booted = [
      clonedCopy,
      { match: simctl("boot", copyUdid) },
      { match: simctl("bootstatus", copyUdid, "-b") },
      { match: simctl("listapps", copyUdid) },
    ];
    const toSwap = [
      ...booted,
      { match: simctl("shutdown", copyUdid) },
      {
        match: simctl("clone", copyUdid, "simlock-seed-device-1", sourcesSet),
        result: { code: 0, stderr: "", stdout: `${settledUdid}\n` },
      },
      { match: sourcesSimctl("shutdown", seedUdid) },
    ];
    const quickRow = {
      source_id: quickSourceId,
      state: "ready",
      udid: seedUdid,
      throwaway_udid: null,
    };
    const cases = [
      {
        name: "it is aborted while the copy is read, and the copy's delete fails",
        script: [
          ...booted,
          { match: simctl("shutdown", copyUdid) },
          { match: simctl("delete", copyUdid), result: failed },
        ],
        abort: true,
        left: [
          { source_id: "device-1", state: "making", udid: null, throwaway_udid: copyUdid },
          quickRow,
        ],
        swept: [simctl("shutdown", copyUdid), simctl("delete", copyUdid)],
        remaining: [quickRow],
      },
      {
        name: "the quick seed's delete fails after the swap committed",
        script: [
          ...toSwap,
          { match: sourcesSimctl("delete", seedUdid), result: failed },
          { match: simctl("delete", copyUdid) },
        ],
        abort: false,
        left: [
          { source_id: "device-1", state: "ready", udid: settledUdid, throwaway_udid: null },
          { ...quickRow, state: "making", throwaway_udid: copyUdid },
        ],
        swept: [
          sourcesSimctl("shutdown", seedUdid),
          sourcesSimctl("delete", seedUdid),
          simctl("shutdown", copyUdid),
          simctl("delete", copyUdid),
        ],
        remaining: [
          { source_id: "device-1", state: "ready", udid: settledUdid, throwaway_udid: null },
        ],
      },
      {
        name: "the copy's delete fails after the swap committed",
        script: [
          ...toSwap,
          { match: sourcesSimctl("delete", seedUdid) },
          { match: simctl("delete", copyUdid), result: failed },
        ],
        abort: false,
        left: [
          { source_id: "device-1", state: "ready", udid: settledUdid, throwaway_udid: null },
          { ...quickRow, state: "making", throwaway_udid: copyUdid },
        ],
        swept: [
          sourcesSimctl("shutdown", seedUdid),
          sourcesSimctl("delete", seedUdid),
          simctl("shutdown", copyUdid),
          simctl("delete", copyUdid),
        ],
        remaining: [
          { source_id: "device-1", state: "ready", udid: settledUdid, throwaway_udid: null },
        ],
      },
    ];
    for (const { name, script, abort, left, swept, remaining } of cases) {
      const database = plantReadySeed(await memorySourceDatabase(), {
        deviceTypeId: driverData.deviceTypeId,
        lineage: [lineageUdid],
        runtimeId: driverData.runtimeId,
        udid: seedUdid,
      });
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
      await plantLaunchServices(filesystem, `${sourcesSet}/${settledUdid}`);
      const runner = new LaunchctlRunner(script);
      const clock = new FakeClock();
      const table = new FakeProcessTable();
      const logger = new RecordingLogger();
      const driver = await createDriver(runner, clock, filesystem, database, logger, undefined, {
        logsRoot,
        processTable: table,
      });
      const controller = new AbortController();
      const settle = driver.settleSeed?.(quickSourceId, { signal: controller.signal });
      const rows = () =>
        database
          .prepare(
            "SELECT source_id, state, udid, throwaway_udid FROM ios_source_data ORDER BY source_id",
          )
          .all();

      if (abort) {
        const state = promiseState(settle as Promise<unknown>);
        await waitForCalls(runner, 4);
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.abort(new Stopped("daemon stopping"));
        clock.advance(2_000);
        await expect(settle, name).rejects.toBeInstanceOf(Stopped);
        expect(state.state).toBe("rejected");
      } else {
        await runToEnd(settle as Promise<unknown>, clock, table, () => [
          launchd(simlockWorld, 100, copyUdid),
        ]);
        await expect(settle, `${name}: the settle answers the new seed`).resolves.toMatchObject({
          sourceId: "device-1",
        });
        expect(logger.warnings, `${name}: the failure is logged`).toEqual([
          expect.stringContaining("could not delete"),
        ]);
      }
      expect(rows(), `${name}: a making row still names what was left`).toEqual(left);

      const restart = new LaunchctlRunner([
        ...swept.map((match) => ({ match })),
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
      ]);
      const next = await iosDriverOver({
        clock: new FakeClock(),
        database,
        driverConfig: { deviceRoot },
        filesystem,
        idGenerator: { generate: () => "restart-1" },
        instanceId,
        logsRoot,
        processRunner: restart,
        simlockHome,
      });
      await next.listSources();
      expect(
        restart.calls.slice(0, swept.length).map((call) => call.args.join(" ")),
        `${name}: the sweep deletes them`,
      ).toEqual(swept.map((step) => step.args.join(" ")));
      expect(rows(), `${name}: the sweep leaves the ready seeds`).toEqual(remaining);
    }
  });

  it("after a settle, the kind's next ensureSeed answers the settled seed, found under the kind's whole key, and makes no new seed", async () => {
    const { database, driver, runner, settle, settleSteps } = await settleToEnd();
    await expect(settle).resolves.toMatchObject({ reason: "idle", sourceId: "device-1" });

    const wholeKey =
      "com.apple.CoreSimulator.SimDeviceType.iPhone-16\u0000com.apple.CoreSimulator.SimRuntime.iOS-26-5";
    expect(`${driverData.deviceTypeId}\u0000${driverData.runtimeId}`, "the fixture's kind").toBe(
      wholeKey,
    );
    expect(
      database
        .prepare(
          "SELECT source_id, settled FROM ios_source_data WHERE kind = 'seed' AND state = 'ready' AND spec_key = ?",
        )
        .all(wholeKey),
      "the settled seed's row is stored under the kind's whole key, device type and runtime",
    ).toEqual([{ settled: 1, source_id: "device-1" }]);
    await expect(
      driver.ensureSeed?.(spec),
      "the kind's next ensureSeed answers the settled seed",
    ).resolves.toEqual({ leases: 0, settled: true, sizeBytes: 6, sourceId: "device-1" });
    expect(
      runner.calls.slice(settleSteps.length).map((call) => call.args.join(" ")),
      "after the settle only the catalog read ran: no new seed was made",
    ).toEqual([listInvocation.args.join(" ")]);
  });

  it("a settle whose signal is aborted after the idle wait, as it shuts the copy down or clones it into the sources set, still saves it: it answers the settled seed, and the kind's next ensureSeed answers it too", async () => {
    for (const step of ["shutdown", "clone"] as const) {
      const { controller, driver, settle } = await settleToEnd(step);

      expect(controller.signal.aborted, `${step}: the signal was aborted as the step ran`).toBe(
        true,
      );
      await expect(settle, `${step}: the settle answers the settled seed`).resolves.toMatchObject({
        reason: "idle",
        sourceId: "device-1",
      });
      await expect(
        driver.ensureSeed?.(spec),
        `${step}: the kind's next ensureSeed answers the settled seed`,
      ).resolves.toEqual({ leases: 0, settled: true, sizeBytes: 6, sourceId: "device-1" });
    }
  });
});

/** why: a settle of the simlock set's quick seed whose copy is idle from its first reading, run to its end; `abortOn` aborts its signal as that save step starts. */
async function settleToEnd(abortOn?: "shutdown" | "clone") {
  const controller = new AbortController();
  const abortAt = (step: "shutdown" | "clone") => {
    if (step === abortOn) controller.abort(new Error("a lease needs the capacity"));
  };
  const inSet = (...args: string[]) => simctlIn(simlockWorld, undefined, ...args);
  const inSources = (...args: string[]) => simctlIn(simlockWorld, sourcesSet, ...args);
  const database = plantReadySeed(await memorySourceDatabase(), {
    deviceTypeId: driverData.deviceTypeId,
    lineage: [lineageUdid],
    runtimeId: driverData.runtimeId,
    udid: seedUdid,
  });
  const filesystem = new MemoryFilesystem();
  await plantManagedDevice(filesystem);
  await filesystem.mkdirp(`${sourcesSet}/${seedUdid}/data`);
  await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
  await plantLaunchServices(filesystem, `${deviceRoot}/${copyUdid}`);
  await plantLaunchServices(filesystem, `${sourcesSet}/${settledUdid}`);
  await filesystem.writeFileAtomic(`${sourcesSet}/${settledUdid}/data/state`, "12345");
  const settleSteps = [
    {
      match: inSet("create", driverData.name, driverData.deviceTypeId, driverData.runtimeId),
      result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
    },
    { match: inSet("boot", copyUdid) },
    { match: inSet("bootstatus", copyUdid, "-b") },
    { match: inSet("listapps", copyUdid) },
    { match: inSet("shutdown", copyUdid), onSpawn: () => abortAt("shutdown") },
    {
      match: inSet("clone", copyUdid, "simlock-seed-device-1", sourcesSet),
      onSpawn: () => abortAt("clone"),
      result: { code: 0, stderr: "", stdout: `${settledUdid}\n` },
    },
    { match: inSources("shutdown", seedUdid) },
    { match: inSources("delete", seedUdid) },
    { match: inSet("delete", copyUdid) },
  ];
  const runner = new LaunchctlRunner([
    ...settleSteps,
    { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
  ]);
  const clock = new FakeClock();
  const table = new FakeProcessTable();
  const driver = await iosDriverOver({
    clock,
    database,
    driverConfig: simlockWorld.config,
    filesystem,
    idGenerator: { generate: () => "device-1" },
    instanceId,
    logsRoot,
    processRunner: runner,
    processTable: table,
    simlockHome,
  });
  const settle = driver.settleSeed?.(quickSourceId, { signal: controller.signal });
  await runToEnd(settle as Promise<unknown>, clock, table, () => [
    launchd(simlockWorld, 100, copyUdid),
    { command: "backboardd", cpuSeconds: 3, pid: 101, ppid: 100 },
  ]);
  return { controller, database, driver, runner, settle, settleSteps };
}

interface Context {
  readonly runner: LaunchctlRunner;
  readonly clock: FakeClock;
  readonly controller: AbortController;
}
