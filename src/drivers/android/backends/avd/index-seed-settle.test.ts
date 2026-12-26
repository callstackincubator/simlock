import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { FakeProcessTable, type ProcessEntry } from "../../../../ports/supervision/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../../../ports/logging/index.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { type AndroidEmulatorLaunchOptions } from "../../index.js";
import {
  androidFilesystem,
  avdDirectory,
  createDriver,
  EmulatorHost,
  legacyHash,
  memoryAndroidSourceDatabase,
  RecordingRunner,
} from "../../testing.js";

const sources = `${avdDirectory}/sources`;

/** why: the `Active jobs:` section of `dumpsys jobscheduler` as two real images printed it, a job running and none. */
const jobsFixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/dumpsys-jobscheduler-${name}.txt`, import.meta.url), "utf8");
const api35Running = jobsFixture("api35-running");
const api36Running = jobsFixture("api36-running");
const api36Idle = jobsFixture("api36-idle");
const JOBS_READ = "shell dumpsys jobscheduler | grep -A 1 Active.jobs:";

/** why: the quick seed `seed_two` is made and copied by a plain provision, as a first lease makes it; the settle's own folder is `seed_three`. */
// why: the driver polls every 5 s on Windows, and the cases state their times on the 2 s poll, so the platform is named here and never read off the machine the tests run on.
async function quickSeedWorld(
  platform: NodeJS.Platform = "darwin",
  emulator?: AndroidEmulatorLaunchOptions,
) {
  const filesystem = await androidFilesystem();
  const host = new EmulatorHost(filesystem);
  const runner = new RecordingRunner(host.runner());
  const clock = new FakeClock();
  const table = new FakeProcessTable();
  const sink = new MemoryLogSink();
  const logger = new JsonLinesLogger({ clock, sink });
  const database = await memoryAndroidSourceDatabase();
  const driver = await createDriver(filesystem, runner, {
    clock,
    database,
    logger,
    ids: ["one", "two", "three", "four"],
    platform,
    processTable: table,
    ...(emulator === undefined ? {} : { emulator }),
  });
  await driver.provision(
    await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" }),
  );
  const warnings = () =>
    sink.records.filter(({ level }) => level === "warn").map(({ message }) => message);
  return { clock, database, driver, filesystem, host, runner, table, warnings };
}

type World = Awaited<ReturnType<typeof quickSeedWorld>>;

/** why: the booted copy's tree as a process table prints it: the emulator the driver spawned and its qemu, using one core for the first minute and none after. */
function emulatorTree(
  rootPid: number,
  nowMs: number,
  busyUntilMs: number,
): readonly ProcessEntry[] {
  const busySeconds = Math.min(nowMs, busyUntilMs) / 1_000;
  return [
    { command: "emulator -avd simlock", cpuSeconds: 0.5, pid: rootPid, ppid: 1 },
    { command: "qemu-system", cpuSeconds: busySeconds, pid: 9_000, ppid: rootPid },
  ];
}

/** why: the fake clock never moves by itself; the poll waits on a timer, so the test steps it until the settle ends, and hands each step's time to the case. */
async function runToEnd(
  settle: Promise<unknown>,
  world: {
    readonly clock: FakeClock;
    readonly host: EmulatorHost;
    readonly table: FakeProcessTable;
  },
  busyUntilMs: number,
  atStep: (nowMs: number) => void,
  ends: "fulfilled" | "rejected" = "fulfilled",
): Promise<void> {
  const state = promiseState(settle);
  for (let step = 0; step < 600 && state.state === "pending"; step += 1) {
    const rootPid = world.host.pidAnswering("emulator-5586");
    if (rootPid !== undefined)
      world.table.set(emulatorTree(rootPid, world.clock.now(), busyUntilMs));
    atStep(world.clock.now());
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (state.state === "pending") world.clock.advance(2_000);
  }
  expect(state.state, "the settle ended within 20 simulated minutes").toBe(ends);
}

/**
 * why: how the guest's network comes up in each case: `dumpsys connectivity` names a default network
 * from the start, or the log announces one at a time while `dumpsys` still says none; and what
 * JobScheduler shows by time, no job at all when a case says nothing (`undefined` fails the read).
 */
const cases: readonly {
  readonly announcedAtMs: number | undefined;
  readonly busyUntilMs: number;
  /** why: ADR 0119 §3: the limit core gave the settle; absent is the driver's own 15 minutes. */
  readonly capAfterReadyMs?: number;
  readonly reason: "idle" | "cap";
  readonly name: string;
  readonly network: number | undefined;
  readonly settledAfterMs: number;
  readonly jobs?: (nowMs: number) => string | undefined;
  readonly slowReads?: boolean;
  readonly warns?: string;
}[] = [
  {
    announcedAtMs: 10_000,
    busyUntilMs: 60_000,
    reason: "idle",
    name: "under 0.35 cores over the last 30 s at 80 s, no job since ready, the listener fired at 10 s",
    network: undefined,
    settledAfterMs: 80_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "idle",
    name: "idle at 80 s, the listener never fired but dumpsys connectivity shows a default network",
    network: 100,
    settledAfterMs: 80_000,
  },
  {
    announcedAtMs: 300_000,
    busyUntilMs: 60_000,
    reason: "idle",
    name: "idle at 80 s with no default network yet: the save waits for the listener",
    network: undefined,
    settledAfterMs: 300_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "idle",
    name: "quiet CPU, but an API 36.1 job runs until 120 s: saved 30 s after the last read that showed one",
    network: 100,
    jobs: (nowMs) => (nowMs < 120_000 ? api36Running : api36Idle),
    settledAfterMs: 144_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "idle",
    name: "an API 35 job runs again from 66 s to 90 s after a lull: the 30 s start again from it",
    network: 100,
    jobs: (nowMs) =>
      nowMs < 40_000 || (nowMs >= 66_000 && nowMs < 90_000) ? api35Running : api36Idle,
    settledAfterMs: 114_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "cap",
    name: "a jobscheduler read that never succeeds counts as a job running: saved at the cap",
    network: 100,
    jobs: () => undefined,
    settledAfterMs: 900_000,
    warns: "could not read a settling copy's running jobs: exit 1",
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "cap",
    name: "an Active jobs: section in a form never seen counts as a job running: saved at the cap",
    network: 100,
    jobs: () => "Active jobs:\n  Slot #0: idle\n",
    settledAfterMs: 900_000,
    warns: "could not read a settling copy's running jobs: no known form",
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    reason: "cap",
    name: "idle at 80 s but no default network by the cap: saved at 900 s",
    network: undefined,
    settledAfterMs: 900_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 880_000,
    reason: "cap",
    name: "idle only at the cap: saved at 900 s",
    network: 100,
    settledAfterMs: 900_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: Number.POSITIVE_INFINITY,
    reason: "cap",
    name: "still busy at the cap: saved at 900 s",
    network: 100,
    settledAfterMs: 900_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: Number.POSITIVE_INFINITY,
    capAfterReadyMs: 300_000,
    reason: "cap",
    name: "never idle with a limit of 300 s: saved at 300 s",
    network: 100,
    settledAfterMs: 300_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    capAfterReadyMs: 300_000,
    reason: "idle",
    name: "idle at 80 s with a limit of 300 s: saved at 80 s",
    network: 100,
    settledAfterMs: 80_000,
  },
  {
    announcedAtMs: undefined,
    busyUntilMs: 60_000,
    capAfterReadyMs: 300_000,
    reason: "cap",
    name: "every process-table read is slow: none is dated late and taken for a quiet copy, so saved at the limit",
    network: 100,
    slowReads: true,
    settledAfterMs: 300_000,
  },
];

/** why: the settle of a source, as core asks for it. */
function startSettle(world: World, sourceId: string): Promise<unknown> {
  const started = world.driver.settleSeed?.(sourceId, { signal: new AbortController().signal });
  if (started === undefined) throw new Error("the driver offers no settleSeed");
  return started;
}

async function letGo(): Promise<void> {
  for (let tick = 0; tick < 20; tick += 1) await new Promise<void>((r) => setImmediate(r));
}

describe("the avd backend settleSeed", () => {
  it("saves an idle copy's snapshot as the seed", async () => {
    for (const scenario of cases) {
      const world = await quickSeedWorld();
      world.host.defaultNetwork = scenario.network;
      world.table.slow = scenario.slowReads === true;
      const callsBefore = world.runner.calls.length;
      const saved = () =>
        world.runner.calls
          .slice(callsBefore)
          .some(
            (call) => call.args.join(" ") === "-s emulator-5586 emu avd snapshot save simlock_boot",
          );
      let savedBeforeAnnouncement: boolean | undefined;

      const settle = world.driver.settleSeed?.("seed_two", {
        signal: new AbortController().signal,
        ...(scenario.capAfterReadyMs === undefined
          ? {}
          : { capAfterReadyMs: scenario.capAfterReadyMs }),
      });
      if (settle === undefined) throw new Error("the driver offers no settleSeed");
      await runToEnd(settle, world, scenario.busyUntilMs, (nowMs) => {
        if (scenario.jobs !== undefined) world.host.jobs = scenario.jobs(nowMs);
        if (nowMs !== scenario.announcedAtMs) return;
        savedBeforeAnnouncement = saved();
        world.host.announceDefaultNetwork();
      });

      await expect(settle, scenario.name).resolves.toMatchObject({
        reason: scenario.reason,
        settledAfterMs: scenario.settledAfterMs,
        sourceId: "seed_three",
      });
      expect(
        world.warnings().filter((line) => line.includes("running jobs")),
        `${scenario.name}: a read that cannot be judged is logged once`,
      ).toEqual(scenario.warns === undefined ? [] : [expect.stringContaining(scenario.warns)]);
      if (scenario.announcedAtMs !== undefined && scenario.announcedAtMs > 80_000) {
        expect(
          savedBeforeAnnouncement,
          `${scenario.name}: nothing was saved before the log line`,
        ).toBe(false);
      }
      await expect(
        world.filesystem.exists(`${sources}/seed_two`),
        `${scenario.name}: the quick seed's folder is deleted when the settle returns`,
      ).resolves.toBe(false);
      await expect(world.filesystem.exists(`${sources}/seed_three/simlock.avd`)).resolves.toBe(
        true,
      );
      const listed = await world.driver.listSources();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: "seed_three", kind: "seed", settled: true });
      expect(listed[0]).not.toHaveProperty("staleReason");
      expect(world.host.openLogcats, "the network listener is closed").toBe(0);
      const after = world.runner.calls.slice(callsBefore);
      expect(
        after.some(
          (call) =>
            call.args.includes("-snapshot") &&
            call.args[call.args.indexOf("-snapshot") + 1] === "simlock_boot",
        ),
        "the copy booted from the quick seed's snapshot",
      ).toBe(true);
      expect(saved(), "the snapshot was saved again in the booted copy").toBe(true);
      expect(
        world.host.pathAnswering("emulator-5586"),
        "the copy's emulator was stopped",
      ).toBeUndefined();
    }
  });

  it("serves a provision of the kind from the quick seed while its settle runs", async () => {
    const world = await quickSeedWorld();
    const settle = world.driver.settleSeed?.("seed_two", { signal: new AbortController().signal });
    if (settle === undefined) throw new Error("the driver offers no settleSeed");
    const settling = settle.catch((error: unknown) => error);
    for (let tick = 0; tick < 20; tick += 1) await new Promise<void>((r) => setImmediate(r));

    const provisioned = world.driver.provision(
      await world.driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" }),
    );
    const state = promiseState(provisioned);
    for (let tick = 0; tick < 50 && state.state === "pending"; tick += 1)
      await new Promise<void>((r) => setImmediate(r));

    expect(state.state, "the provision did not wait for the settle").toBe("fulfilled");
    await expect(world.filesystem.exists(`${sources}/seed_two/simlock.avd`)).resolves.toBe(true);
    await runToEnd(settling, world, 60_000, () => undefined);
  });

  it("throws and leaves the quick seed when the save does not list, the emulator exits or the settle is aborted", async () => {
    const controller = new AbortController();
    const stopping = new Error("the daemon is stopping");
    const scenarios = [
      {
        verify: (error: unknown) =>
          expect((error as Error).message).toMatch(/boot snapshot simlock_boot was not saved/),
        name: "a snapshot that is not listed",
        prepare: (world: World) => {
          world.host.snapshotListing = "";
        },
      },
      {
        atStep: (nowMs: number, world: World) => {
          if (nowMs === 10_000) world.host.crash("emulator-5586");
        },
        verify: (error: unknown) => expect((error as Error).message).toMatch(/exited/),
        name: "an emulator that exits early",
      },
      {
        atStep: (nowMs: number) => {
          if (nowMs === 50_000) controller.abort(stopping);
        },
        verify: (error: unknown) => expect(error).toBe(stopping),
        name: "an abort",
      },
    ];
    for (const scenario of scenarios) {
      const world = await quickSeedWorld();
      scenario.prepare?.(world);

      const settle = world.driver.settleSeed?.("seed_two", { signal: controller.signal });
      if (settle === undefined) throw new Error("the driver offers no settleSeed");
      const outcome = settle.catch((error: unknown) => error);
      await runToEnd(outcome, world, 60_000, (nowMs) => scenario.atStep?.(nowMs, world));

      const error = await outcome;
      scenario.verify(error);
      await expect(
        world.filesystem.exists(`${sources}/seed_three`),
        `${scenario.name}: the settle's folder is deleted at once`,
      ).resolves.toBe(false);
      await expect(
        world.driver.listSources(),
        `${scenario.name}: the quick seed is still the kind's seed`,
      ).resolves.toMatchObject([{ id: "seed_two", settled: false }]);
      await expect(world.filesystem.exists(`${sources}/seed_two/simlock.avd`)).resolves.toBe(true);
      expect(
        world.host.pathAnswering("emulator-5586"),
        `${scenario.name}: nothing runs`,
      ).toBeUndefined();
    }
  });

  it("a settle whose signal is aborted after the idle wait, as the copy's snapshot is saved, still saves it: it answers the settled seed, which is the kind's seed afterwards", async () => {
    const world = await quickSeedWorld();
    const controller = new AbortController();
    const run = world.runner.run.bind(world.runner);
    vi.spyOn(world.runner, "run").mockImplementation((command, args, options) => {
      if (args.join(" ") === "-s emulator-5586 emu avd snapshot save simlock_boot") {
        controller.abort(new Error("a lease needs the capacity"));
      }
      return run(command, args, options);
    });

    const settle = world.driver.settleSeed?.("seed_two", { signal: controller.signal });
    if (settle === undefined) throw new Error("the driver offers no settleSeed");
    await runToEnd(settle, world, 60_000, () => undefined);

    expect(controller.signal.aborted, "the signal was aborted as the save ran").toBe(true);
    await expect(settle, "the settle answers the settled seed").resolves.toMatchObject({
      sourceId: "seed_three",
    });
    await expect(
      world.driver.listSources(),
      "the settled seed is the kind's seed",
    ).resolves.toMatchObject([{ id: "seed_three", kind: "seed", settled: true }]);
  });

  it("reads the process table every 2 s, and every 5 s on Windows where each read starts a PowerShell, and JobScheduler on the first read 5 s after the last", async () => {
    for (const [platform, pollMs, jobsMs] of [
      ["darwin", 2_000, 6_000],
      ["win32", 5_000, 5_000],
    ] as const) {
      const world = await quickSeedWorld(platform);
      world.host.jobs = api36Running;
      const jobsAt: number[] = [];
      const run = world.runner.run.bind(world.runner);
      vi.spyOn(world.runner, "run").mockImplementation((command, args, options) => {
        if (args.slice(2).join(" ") === JOBS_READ) jobsAt.push(world.clock.now());
        return run(command, args, options);
      });
      const readAt: number[] = [];
      const list = world.table.list.bind(world.table);
      vi.spyOn(world.table, "list").mockImplementation(() => {
        readAt.push(world.clock.now());
        return list();
      });
      const settle = startSettle(world, "seed_two");
      const state = promiseState(settle);
      for (let step = 0; step < 800 && state.state === "pending"; step += 1) {
        if (step === 400) world.host.jobs = api36Idle;
        const rootPid = world.host.pidAnswering("emulator-5586");
        if (rootPid !== undefined)
          world.table.set(emulatorTree(rootPid, world.clock.now(), 60_000));
        await letGo();
        world.clock.advance(1_000);
      }
      await settle;

      const jobGaps = new Set(jobsAt.slice(1).map((at, index) => at - (jobsAt[index] ?? 0)));
      expect(jobsAt.length, `${platform}: JobScheduler was read many times`).toBeGreaterThan(10);
      expect(
        jobGaps,
        `${platform}: every JobScheduler read follows the last by ${jobsMs} ms`,
      ).toEqual(new Set([jobsMs]));
      const gaps = readAt.slice(1).map((at, index) => at - (readAt[index] ?? 0));
      expect(gaps.length, `${platform}: the table was read many times`).toBeGreaterThan(10);
      expect(new Set(gaps), `${platform}: every read follows the last by ${pollMs} ms`).toEqual(
        new Set([pollMs]),
      );
    }
  });

  it("settles seeds early, so core's early settle reaches it", async () => {
    const world = await quickSeedWorld();
    expect(world.driver.settlesSeedsEarly).toBe(true);
  });

  it("refuses a source that is no ready quick seed", async () => {
    const refused = await quickSeedWorld();
    await runToEnd(startSettle(refused, "seed_two"), refused, 60_000, () => undefined);
    for (const sourceId of ["seed_nope", "seed_three"]) {
      await expect(startSettle(refused, sourceId), sourceId).rejects.toThrow(
        `Android keeps no ready quick seed ${sourceId}`,
      );
    }

    const running = await quickSeedWorld();
    const settling = startSettle(running, "seed_two");
    await letGo();
    const second = startSettle(running, "seed_three");
    const answer = promiseState(second.catch((error: unknown) => error));
    await letGo();
    expect(answer.state, "a settle that is still making is refused at once").toBe("fulfilled");
    await expect(second).rejects.toThrow("Android keeps no ready quick seed seed_three");
    await runToEnd(settling, running, 60_000, () => undefined);

    const filesystem = await androidFilesystem();
    const withoutTable = await createDriver(
      filesystem,
      new RecordingRunner(new EmulatorHost(filesystem).runner()),
    );
    expect(withoutTable.settleSeed, "a driver given no process table offers no settle").toBe(
      undefined,
    );
  });

  it("boots the settle's copy under the quick seed's graphics and keeps them in the settled seed, whether the quick seed records them or an older version's hash names them", async () => {
    const launch = { audio: true, bootAnimation: true, gpu: "auto", headless: false };
    const settled = async (
      emulator: AndroidEmulatorLaunchOptions | undefined,
      older?: readonly string[],
    ): Promise<{ readonly flags: readonly string[]; readonly staleReason: string | undefined }> => {
      const world = await quickSeedWorld("darwin", emulator);
      if (older !== undefined) {
        const configPath = `${sources}/seed_two/simlock.avd/config.ini`;
        const config = await world.filesystem.readFile(configPath);
        const kept = config.split("\n").filter((line) => !/^simlock\.(headless|gpu)=/.test(line));
        await world.filesystem.writeFileAtomic(configPath, kept.join("\n"));
        const row = world.database
          .prepare("SELECT image_identity, emulator_version FROM android_source_data")
          .get() as { image_identity: string; emulator_version: string };
        world.database.prepare("UPDATE android_source_data SET config_hash = ?").run(
          legacyHash([
            row.image_identity,
            row.emulator_version,
            kept
              .filter((line) => /^(image\.sysdir\.1|hw\.|disk\.dataPartition\.)/.test(line))
              .sort()
              .join("\n"),
            ...older,
            "wifi=-feature -WiFiPacketStream",
          ]),
        );
      }
      world.host.defaultNetwork = 100;
      const callsBefore = world.runner.calls.length;
      const settle = startSettle(world, "seed_two");
      await runToEnd(settle, world, 60_000, () => undefined);
      const [listed] = await world.driver.listSources();
      const launches = world.runner.calls
        .slice(callsBefore)
        .filter((call) => call.args.includes("-avd"));
      return {
        flags: launches.flatMap((call) =>
          call.args.filter((arg) => ["-no-window", "-gpu", "host"].includes(arg)),
        ),
        staleReason: listed?.staleReason,
      };
    };

    expect({
      "made by this version, config unset": await settled(undefined),
      "made by this version under host": await settled({ ...launch, gpu: "host" }),
      "older, names headless and auto": await settled({ ...launch, headless: true }, [
        "headless=true",
        "gpu=auto",
      ]),
      "older, names no graphics, config now headless": await settled(
        { ...launch, headless: true },
        [],
      ),
    }).toEqual({
      "made by this version, config unset": { flags: ["-no-window"], staleReason: undefined },
      "made by this version under host": { flags: ["-gpu", "host"], staleReason: undefined },
      "older, names headless and auto": { flags: ["-no-window"], staleReason: undefined },
      "older, names no graphics, config now headless": {
        flags: [],
        staleReason: "android.emulator launch settings changed",
      },
    });
  });
});
