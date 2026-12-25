import { afterEach, describe, expect, it, vi } from "vitest";
import { workerUpdateControl } from "./update-control.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { JsonLinesLogger, MemoryLogSink, type Logger } from "../ports/logging/index.js";
import {
  FakeNpmCli,
  FakeReleaseCheck,
  FakeUpdaterLauncher,
  type NpmOutcome,
  type ReleaseCheck,
} from "../ports/service/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { promiseState } from "../test-support/promise-state.js";
import { eventPayload } from "../test-support/events.js";
import type { StoredDatabases } from "./stored-databases.js";
import {
  createClient,
  createHarness,
  deferred,
  flush,
  hello,
  leaseIdOf,
  stopTestDaemons,
} from "./test-server.js";

afterEach(stopTestDaemons);

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function utcMinuteOfDay(epochMs: number): number {
  return Math.floor((epochMs % DAY_MS) / 60_000);
}

function npmWith(
  published: Record<string, string>,
  latest: string,
  view: NpmOutcome = { ok: true, output: latest },
): FakeNpmCli {
  return new FakeNpmCli({
    view: [view],
    globalRoot: [{ ok: true, output: "/opt" }],
    versions: [{ ok: true, value: ["0.11.0", ...Object.keys(published)] }],
    times: [{ ok: true, value: { "0.11.0": "2026-11-01T00:00:00.000Z", ...published } }],
    field: [{ ok: true, value: null }],
  });
}

// why: a gate on the install check holds an attempt open, so a test can make a lease end or a stop arrive while one runs.
class GatedNpm extends FakeNpmCli {
  readonly entered = deferred<void>();
  #calls = 0;

  constructor(
    private readonly gate: Promise<void>,
    private readonly gatedCall = 1,
  ) {
    super({
      view: [{ ok: true, output: "0.12.0" }],
      globalRoot: [{ ok: true, output: "/opt" }],
      versions: [{ ok: true, value: ["0.11.0", "0.12.0"] }],
      times: [{ ok: true, value: { "0.12.0": "2026-12-11T12:00:00.000Z" } }],
      field: [{ ok: true, value: null }],
    });
  }

  override async globalRoot(): Promise<NpmOutcome> {
    this.#calls += 1;
    if (this.#calls === this.gatedCall) {
      this.entered.resolve();
      await this.gate;
    }
    return super.globalRoot();
  }
}

// why: reads what a test asks for at the moment the updater is launched, so it can tell what was stored before the launch from what was stored after.
class SpyLauncher extends FakeUpdaterLauncher {
  atLaunch: (() => Promise<void>) | undefined;

  override async launch(...args: Parameters<FakeUpdaterLauncher["launch"]>) {
    await this.atLaunch?.();
    return super.launch(...args);
  }
}

interface RigExtra {
  readonly view?: NpmOutcome;
  readonly packageRoot?: string;
  readonly databases?: StoredDatabases;
  readonly releaseCheck?: ReleaseCheck;
  readonly otherRoleRunning?: boolean | (() => boolean);
  readonly autoUpdateFile?: string | Error;
  readonly resultFile?: string;
  readonly launcher?: FakeUpdaterLauncher;
  readonly logger?: Logger;
  readonly npm?: FakeNpmCli;
  readonly version?: string;
  readonly settle?: () => Promise<void>;
  readonly updater?: LiveUpdaterRig;
  readonly driver?: FakeDriver;
}

interface LiveUpdaterRig {
  readonly supervisor: FakeProcessSupervisor;
  readonly lock: string;
}

function liveUpdaterOf(role: "worker" | "gateway"): LiveUpdaterRig {
  const supervisor = new FakeProcessSupervisor([555]);
  supervisor.answerCommandLine(555, "/usr/bin/node /opt/simlock/dist/updater/main.js");
  return { supervisor, lock: JSON.stringify({ pid: 555, role, to: "0.12.0" }) };
}

function optionalUpdate(extra: RigExtra) {
  return {
    ...(extra.packageRoot === undefined ? {} : { packageRoot: extra.packageRoot }),
    ...(extra.autoUpdateFile === undefined ? {} : { autoUpdateFile: extra.autoUpdateFile }),
    ...(extra.logger === undefined ? {} : { logger: extra.logger }),
    ...extra.updater,
    ...(extra.databases === undefined ? {} : { databases: extra.databases }),
    ...(extra.releaseCheck === undefined ? {} : { releaseCheck: extra.releaseCheck }),
    ...(extra.resultFile === undefined ? {} : { resultFile: extra.resultFile }),
    ...(extra.otherRoleRunning === undefined ? {} : { otherRoleRunning: extra.otherRoleRunning }),
  };
}

function npmFor(extra: RigExtra): FakeNpmCli {
  return extra.npm ?? npmWith({ "0.12.0": "2026-12-11T12:00:00.000Z" }, "0.12.0", extra.view);
}

describe("a worker with update.auto on", () => {
  const rigFor = (extra: RigExtra) => rig({ auto: "latest" }, undefined, undefined, extra);
  async function rig(
    config: { auto: "latest" | "patch"; window?: string },
    gateway: { url: string; token: string } | undefined = undefined,
    leaseConfig: { defaultTtlMs: number; maxTtlMs?: number } | undefined = undefined,
    extra: RigExtra = {},
  ) {
    const npm = npmFor(extra);
    const launcher = extra.launcher ?? new FakeUpdaterLauncher();
    const clock = new FakeClock(NOW);
    const harness = await createHarness({
      clock,
      iosMaxDevices: 1,
      includeNuke: true,
      ...(extra.driver === undefined ? {} : { driver: extra.driver }),
      ...(extra.settle === undefined ? {} : { settle: extra.settle }),
      ...(leaseConfig === undefined ? {} : { lease: leaseConfig }),
      config: { update: config, ...(gateway === undefined ? {} : { gateway }) },
      update: {
        npm,
        launcher,
        version: extra.version ?? "0.11.0",
        localMinuteOfDay: utcMinuteOfDay,
        ...optionalUpdate(extra),
      },
    });
    const started: unknown[] = [];
    harness.eventBus.subscribe("daemon.update-started", (envelope) => {
      started.push(envelope.payload);
    });
    const client = await createClient(harness.socketPath);
    await hello(client);
    const lease = async (requesterId: string) =>
      client.request("lease.request", {
        requesterId,
        model: "iPhone 16",
        osVersion: "26.5",
        platform: "ios",
      });
    const skipped: unknown[] = [];
    harness.eventBus.subscribe("daemon.update-skipped", (envelope) => {
      skipped.push(envelope.payload);
    });
    const autoUpdate = async (): Promise<unknown> =>
      ((await client.request("status.get", {})).payload as { daemon: { autoUpdate: unknown } })
        .daemon.autoUpdate;
    const stored = async (): Promise<unknown> =>
      JSON.parse(
        await harness.updateFilesystem.readFile("/data/auto-update.json").catch(() => "{}"),
      );
    return {
      ...harness,
      autoUpdate,
      stored,
      client,
      clock,
      launcher,
      lease,
      npm,
      skipped,
      started,
    };
  }

  it("starts the update as simlock update would at an idle moment inside its window, and daemon.update-started says automatic", async () => {
    const spy = new SpyLauncher();
    const idle = await rig({ auto: "latest" }, undefined, undefined, { launcher: spy });
    let storedAtLaunch: unknown;
    spy.atLaunch = async () => {
      storedAtLaunch = await idle.stored();
    };
    await advanceUntil(idle.clock, () => idle.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(idle.launcher.launches).toMatchObject([
      { from: "0.11.0", to: "0.12.0", role: "worker" },
    ]);
    expect(idle.started).toEqual([
      { from: "0.11.0", to: "0.12.0", forced: false, automatic: true },
    ]);
    expect(storedAtLaunch, "S1 holds the update from before the launch").toEqual({
      pending: { from: "0.11.0", to: "0.12.0", at: idle.clock.now() },
    });
    idle.clock.advance(60 * 60_000);
    await flush();
    expect(
      idle.launcher.launches,
      "the ticks while it installs launch no second updater",
    ).toHaveLength(1);

    const windowed = await rig({ auto: "latest", window: "02:00-05:00" });
    windowed.clock.advance(13 * 60 * 60_000);
    await flush();
    expect(windowed.launcher.launches).toEqual([]);
    await advanceUntil(windowed.clock, () => windowed.launcher.launches.length > 0, {
      withinMs: 2 * 60 * 60_000,
      stepMs: 60_000,
    });
    expect(windowed.clock.now()).toBeGreaterThanOrEqual(Date.parse("2026-12-17T02:00:00.000Z"));
    expect(windowed.clock.now()).toBeLessThan(Date.parse("2026-12-17T05:00:00.000Z"));

    const busy = await rig({ auto: "latest" }, undefined, { defaultTtlMs: 3_600_000 });
    const holder = leaseIdOf(await busy.lease("holder"));
    const behind = busy.lease("behind");
    await flush();
    busy.clock.advance(30 * 60_000);
    await flush();
    expect(busy.launcher.launches, "a lease is held and a request waits").toEqual([]);
    await busy.client.request("lease.release", { leaseId: holder });
    const granted = leaseIdOf(await behind);
    await flush();
    expect(busy.launcher.launches, "the queued request took the lease").toEqual([]);
    await busy.client.request("lease.release", { leaseId: granted });
    await expect.poll(() => busy.launcher.launches.length).toBe(1);
    expect(busy.clock.now()).toBe(NOW + 30 * 60_000);

    const expiring = await rig({ auto: "latest" }, undefined, {
      defaultTtlMs: 62 * 60_000,
      maxTtlMs: 62 * 60_000,
    });
    await expiring.lease("holder");
    expiring.clock.advance(61 * 60_000);
    await flush();
    expect(expiring.launcher.launches, "the lease is still held").toEqual([]);
    expiring.clock.advance(60_000);
    await expect.poll(() => expiring.launcher.launches.length).toBe(1);
    expect(expiring.clock.now(), "the expiry started it, not the next tick").toBe(
      NOW + 62 * 60_000,
    );

    const joined = await rig({ auto: "latest" }, { url: "https://gateway.test", token: "t" });
    joined.clock.advance(DAY_MS);
    await flush();
    expect(joined.launcher.launches).toEqual([]);
  });

  it("leaves S1 as the last of two overlapping update.pause and update.resume made it, whichever write the disk finishes first", async () => {
    const worker = await rigFor({});
    const slow = deferred<void>();
    const reached = deferred<void>();
    const overtaken = deferred<void>();
    const fs = worker.updateFilesystem;
    const original = fs.writeFileAtomic.bind(fs);
    let writes = 0;
    // why: the first write to S1 (the pause's) is the slow one, as a disk may finish two writes in either order.
    fs.writeFileAtomic = async (path, contents, options) => {
      if (!path.endsWith("auto-update.json")) return original(path, contents, options);
      writes += 1;
      if (writes === 1) {
        reached.resolve();
        await slow.promise;
        return original(path, contents, options);
      }
      await original(path, contents, options);
      overtaken.resolve();
    };

    const pause = worker.client.request("update.pause", {});
    await reached.promise;
    const resume = worker.client.request("update.resume", {});
    // why: the resume's own write finishes first only when nothing orders the two; a serialized writer holds it back, so the wait is bounded.
    await Promise.race([overtaken.promise, new Promise((resolve) => setTimeout(resolve, 200))]);
    slow.resolve();
    await Promise.all([pause, resume]);

    expect(await worker.stored(), "the file says what the status says").toEqual({});
    expect(await worker.autoUpdate()).toMatchObject({ paused: false });
  });

  it("update.pause makes a lone worker's tick start nothing and drops a stored now, update.now starts outside the window, update.resume drops a failed release, a halt and a pause so the next tick tries it, and a joined worker's updates are its gateway's", async () => {
    const paused = await rig({ auto: "latest" });
    const pausedAnswer = await paused.client.request("update.pause", {});
    paused.clock.advance(DAY_MS);
    await flush();

    expect(pausedAnswer.payload).toMatchObject({
      autoUpdate: { paused: true, policy: "latest" },
      rollout: null,
    });
    expect(paused.launcher.launches, "no launch in a day while paused").toEqual([]);

    const asked = await rig({ auto: "latest", window: "02:00-05:00" });
    await asked.client.request("update.now", {});
    expect(await asked.stored(), "now is stored before the pause").toMatchObject({
      now: { at: NOW },
    });
    await asked.client.request("update.pause", {});
    expect(await asked.stored(), "a pause drops a stored now").toEqual({ paused: true });

    // why: call 1 is the tick's install check and call 2 the one inside the start, each an await a pause can land in before the updater launches.
    for (const gatedCall of [1, 2]) {
      let openCheck = (): void => undefined;
      const checking = await rig({ auto: "latest" }, undefined, undefined, {
        npm: new GatedNpm(
          new Promise<void>((resolve) => {
            openCheck = resolve;
          }),
          gatedCall,
        ),
      });
      checking.clock.advance(5 * 60_000);
      await flush();
      await checking.client.request("update.pause", {});
      openCheck();
      await flush();
      expect(
        checking.launcher.launches,
        `a pause during install check ${gatedCall} stops the launch`,
      ).toEqual([]);
      expect(
        await checking.stored(),
        `and leaves no pending a crash would read (${gatedCall})`,
      ).toEqual({
        paused: true,
      });
    }

    const closed = await rig({ auto: "latest", window: "02:00-05:00" });
    closed.clock.advance(30 * 60_000);
    await flush();
    expect(closed.launcher.launches, "12:30 is outside the window").toEqual([]);
    await closed.client.request("update.now", {});
    await advanceUntil(closed.clock, () => closed.launcher.launches.length > 0, {
      withinMs: 10 * 60_000,
      stepMs: 60_000,
    });
    expect(closed.launcher.launches).toMatchObject([{ from: "0.11.0", to: "0.12.0" }]);

    const failed = await rig({ auto: "latest" }, undefined, undefined, {
      autoUpdateFile: JSON.stringify({
        failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 1 },
      }),
    });
    failed.clock.advance(30 * 60_000);
    await flush();
    expect(failed.launcher.launches, "the failed release is held back").toEqual([]);
    await failed.client.request("update.resume", {});
    await advanceUntil(failed.clock, () => failed.launcher.launches.length > 0, {
      withinMs: 10 * 60_000,
      stepMs: 60_000,
    });
    expect(failed.launcher.launches).toMatchObject([{ to: "0.12.0" }]);

    const stopped = await rig({ auto: "latest" }, undefined, undefined, {
      autoUpdateFile: JSON.stringify({
        halted: {
          to: "0.12.0",
          workerId: "wrk_a",
          reason: "worker-failed",
          message: "worker wrk_a failed to update",
          at: 1,
        },
        paused: true,
        failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 1 },
      }),
    });
    expect(await stopped.autoUpdate(), "halted and paused before the resume").toMatchObject({
      halted: { workerId: "wrk_a" },
      paused: true,
    });
    await stopped.client.request("update.resume", {});
    expect(await stopped.stored(), "a resume drops all three").toEqual({});
    expect(await stopped.autoUpdate()).toMatchObject({ halted: null, paused: false });

    const nothing = await rig({ auto: "latest", window: "02:00-05:00" }, undefined, undefined, {
      npm: npmWith({}, "0.11.0"),
    });
    await nothing.client.request("update.now", {});
    expect(await nothing.stored(), "now is stored").toMatchObject({ now: { at: NOW } });
    nothing.clock.advance(10 * 60_000);
    await flush();
    expect(await nothing.stored(), "a tick that finds no release drops it").toEqual({});

    const joined = await rig({ auto: "latest" }, { url: "https://gateway.test", token: "t" });
    await expect(joined.client.request("update.pause", {})).resolves.toMatchObject({
      ok: false,
      error: {
        code: "BAD_REQUEST",
        message: "this worker's updates are managed by its gateway",
      },
    });
  });

  it("drops a stored now when a tick skips its release before or at the launch, and honours it only for 24 hours", async () => {
    const closed = { auto: "latest", window: "02:00-05:00" } as const;
    const unsupported = await rig(closed, undefined, undefined, { packageRoot: "/src/simlock" });
    await unsupported.client.request("update.now", {});
    expect(await unsupported.stored(), "now is stored").toMatchObject({ now: { at: NOW } });
    unsupported.clock.advance(10 * 60_000);
    await flush();
    expect(await unsupported.autoUpdate()).toMatchObject({
      lastSkip: { reason: "unsupported-install" },
    });
    expect(await unsupported.stored(), "a skip before the launch drops now").toEqual({});

    let calls = 0;
    const between = await rig(closed, undefined, undefined, {
      otherRoleRunning: () => (calls += 1) > 1,
    });
    await between.client.request("update.now", {});
    between.clock.advance(10 * 60_000);
    await flush();
    expect(await between.autoUpdate()).toMatchObject({ lastSkip: { reason: "shared-install" } });
    expect(between.launcher.launches).toEqual([]);
    expect(await between.stored(), "a skip at the launch drops now").toEqual({});

    const holdingLease = { defaultTtlMs: 3 * DAY_MS, maxTtlMs: 3 * DAY_MS };
    const launchesAfter = async (askedAgoMs: number): Promise<number> => {
      const worker = await rig(closed, undefined, holdingLease);
      const granted = leaseIdOf(await worker.lease("holder"));
      await worker.client.request("update.now", {});
      worker.clock.advance(askedAgoMs);
      await flush();
      expect(worker.launcher.launches, "a held lease keeps the update waiting").toEqual([]);
      await worker.client.request("lease.release", { leaseId: granted });
      worker.clock.advance(10 * 60_000);
      await flush();
      return worker.launcher.launches.length;
    };
    expect(await launchesAfter(60 * 60_000), "asked an hour ago, outside the window").toBe(1);
    expect(await launchesAfter(DAY_MS - 1), "asked 1 ms short of 24 hours ago").toBe(1);
    expect(await launchesAfter(DAY_MS), "asked exactly 24 hours ago").toBe(0);
    expect(await launchesAfter(25 * 60 * 60_000), "asked 25 hours ago, outside the window").toBe(0);
  });

  const off = {
    policy: "off",
    window: null,
    minAgeMs: 259_200_000,
    managedBy: null,
    lastUpdate: null,
    lastSkip: null,
    paused: false,
    halted: null,
  };
  async function autoUpdateOf(
    config: NonNullable<Parameters<typeof createHarness>[0]>["config"],
  ): Promise<unknown> {
    const harness = await createHarness(config === undefined ? {} : { config });
    const client = await createClient(harness.socketPath);
    await hello(client);
    const status = await client.request("status.get", {});
    return (status.payload as { daemon: { autoUpdate?: unknown } }).daemon.autoUpdate;
  }

  it("keeps what a gateway's rollout wrote to auto-update.json when an automatic attempt stores its pending", async () => {
    const spy = new SpyLauncher();
    const idle = await rig({ auto: "latest" }, undefined, undefined, { launcher: spy });
    const file = idle.updateCoordinator?.autoFile();
    await file?.update((record) => ({ ...record, announced: "0.10.0" }));
    let storedAtLaunch: unknown;
    spy.atLaunch = async () => {
      storedAtLaunch = await idle.stored();
    };

    await advanceUntil(idle.clock, () => idle.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });

    expect(storedAtLaunch).toEqual({
      announced: "0.10.0",
      pending: { from: "0.11.0", to: "0.12.0", at: idle.clock.now() },
    });
  });

  it("reads auto-update.json from disk through autoFile() before the start has loaded it, so an update keeps what the file holds", async () => {
    const halted = {
      to: "0.12.0",
      workerId: "w1",
      reason: "worker-failed",
      message: "failed",
      at: 5,
    };
    const failed = { from: "0.11.0", to: "0.12.0", stage: "installing", at: 4 };
    const resultFileGate = deferred<void>();
    const harness = await createHarness({
      start: false,
      update: {
        npm: new FakeNpmCli(),
        launcher: new FakeUpdaterLauncher(),
        version: "0.11.0",
        autoUpdateFile: JSON.stringify({ halted, failed }),
        resultFileGate: resultFileGate.promise,
      },
    });
    const started = harness.daemon.start();
    const file = harness.updateCoordinator?.autoFile();

    await file?.update((record) => ({ ...record, paused: true }));

    resultFileGate.resolve();
    await started;
    expect(JSON.parse(await harness.updateFilesystem.readFile("/data/auto-update.json"))).toEqual({
      halted,
      failed,
      paused: true,
    });
  });

  it("keeps a pause that lands while the start reads auto-update.json, in memory and on disk", async () => {
    const reached = deferred<void>();
    const release = deferred<void>();
    const harness = await createHarness({
      start: false,
      update: {
        npm: new FakeNpmCli(),
        launcher: new FakeUpdaterLauncher(),
        version: "0.11.0",
        autoUpdateFile: JSON.stringify({ announced: "0.10.0" }),
        autoUpdateReadGate: { reached: () => reached.resolve(), release: release.promise },
      },
    });
    const started = harness.daemon.start();
    await reached.promise;
    const file = harness.updateCoordinator?.autoFile();
    const paused = file?.update((record) => ({ ...record, paused: true }));

    release.resolve();
    await started;
    await paused;
    expect(harness.updateCoordinator?.autoState()).toEqual({ announced: "0.10.0", paused: true });
    expect(JSON.parse(await harness.updateFilesystem.readFile("/data/auto-update.json"))).toEqual({
      announced: "0.10.0",
      paused: true,
    });
  });

  it("keeps a pause asked for in the moment a tick drops the operator's now", async () => {
    const paused = await rig({ auto: "latest" }, undefined, undefined, {
      npm: npmWith({}, "0.11.0"),
    });
    await paused.client.request("update.now", {});
    expect(await paused.stored()).toMatchObject({ now: { at: NOW } });

    const asked = paused.updateCoordinator
      ?.autoFile()
      .update((record) => ({ ...record, paused: true }));
    paused.clock.advance(5 * 60_000);
    await asked;
    await flush();

    expect(await paused.stored()).toEqual({ paused: true });
  });

  it("stops showing a failed-before skip as soon as update.resume clears the failure, before the next tick", async () => {
    const failed = await rig({ auto: "latest" }, undefined, undefined, {
      autoUpdateFile: JSON.stringify({
        failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 1 },
      }),
    });
    const skipOf = async () =>
      (
        (await failed.client.request("status.get", {})).payload as {
          daemon: { autoUpdate: { lastSkip: unknown } };
        }
      ).daemon.autoUpdate.lastSkip;
    failed.clock.advance(30 * 60_000);
    await flush();
    expect(await skipOf()).toMatchObject({ reason: "failed-before", to: "0.12.0" });

    await failed.client.request("update.resume", {});

    expect(await skipOf()).toBeNull();
  });

  it("keeps the lastUpdate the start computed when a rollout call lands while the start's own write of auto-update.json is in flight", async () => {
    const reached = deferred<void>();
    const release = deferred<void>();
    const harness = await createHarness({
      start: false,
      update: {
        npm: new FakeNpmCli(),
        launcher: new FakeUpdaterLauncher(),
        version: "0.12.0",
        autoUpdateFile: JSON.stringify({ pending: { from: "0.11.0", to: "0.12.0", at: 3 } }),
        autoUpdateWriteGate: { reached: () => reached.resolve(), release: release.promise },
      },
    });
    const started = harness.daemon.start();
    await reached.promise;
    const file = harness.updateCoordinator?.autoFile();
    const paused = file?.update((record) => ({ ...record, paused: true }));

    release.resolve();
    await started;
    await paused;
    const expected = { lastUpdate: expect.objectContaining({ from: "0.11.0", to: "0.12.0" }) };
    expect(harness.updateCoordinator?.autoState()).toMatchObject({ ...expected, paused: true });
    expect(
      JSON.parse(await harness.updateFilesystem.readFile("/data/auto-update.json")),
    ).toMatchObject({ ...expected, paused: true });
  });

  it("keeps what auto-update.json holds when a worker's update.pause lands before the start has loaded it", async () => {
    const halted = { to: "0.12.0", workerId: "w1", reason: "worker-failed", message: "f", at: 5 };
    const harness = await createHarness({
      start: false,
      update: {
        npm: new FakeNpmCli(),
        launcher: new FakeUpdaterLauncher(),
        version: "0.11.0",
        autoUpdateFile: JSON.stringify({ halted }),
      },
    });
    const control = workerUpdateControl({
      autoUpdate: () => undefined,
      clock: new FakeClock(0),
      config: {} as never,
      coordinator: harness.updateCoordinator as NonNullable<typeof harness.updateCoordinator>,
    });

    await control.pause();
    await harness.daemon.start();

    expect(JSON.parse(await harness.updateFilesystem.readFile("/data/auto-update.json"))).toEqual({
      halted,
      paused: true,
    });
  });

  it("carries autoUpdate (the policy, who manages it, the last skip), and emits one daemon.update-skipped for each new skip", async () => {
    expect(await autoUpdateOf(undefined)).toEqual(off);
    expect(await autoUpdateOf({ update: { auto: "latest", window: "02:00-05:00" } })).toEqual({
      ...off,
      policy: "latest",
      window: "02:00-05:00",
    });
    expect(
      await autoUpdateOf({
        update: { auto: "patch", minAgeMs: 0 },
        gateway: { url: "https://gateway.test", token: "t" },
      }),
    ).toEqual({ ...off, policy: "patch", minAgeMs: 0, managedBy: "gateway" });

    const skipOf = async (extra: RigExtra) => {
      const worker = await rigFor(extra);
      worker.clock.advance(11 * 60_000);
      await flush();
      return worker;
    };
    const twoReleases = new FakeNpmCli({
      view: [
        { ok: true, output: "0.12.0" },
        { ok: true, output: "0.13.0" },
      ],
      globalRoot: [{ ok: true, output: "/opt" }],
      versions: [
        { ok: true, value: ["0.11.0", "0.12.0"] },
        { ok: true, value: ["0.11.0", "0.12.0", "0.13.0"] },
      ],
      times: [
        { ok: true, value: { "0.12.0": "2026-12-11T12:00:00.000Z" } },
        {
          ok: true,
          value: { "0.12.0": "2026-12-11T12:00:00.000Z", "0.13.0": "2026-12-12T12:00:00.000Z" },
        },
      ],
      field: [{ ok: true, value: null }],
    });
    const unsupported = await skipOf({ packageRoot: "/src/simlock", npm: twoReleases });
    expect(unsupported.launcher.launches).toEqual([]);
    expect(await unsupported.autoUpdate()).toMatchObject({
      lastSkip: {
        to: "0.12.0",
        reason: "unsupported-install",
        message: expect.stringContaining("found /src/simlock"),
        at: NOW + 11 * 60_000,
      },
    });
    expect(unsupported.skipped, "one event over two ticks").toHaveLength(1);
    await advanceUntil(unsupported.clock, () => unsupported.skipped.length > 1, {
      withinMs: 2 * DAY_MS,
      stepMs: 5 * 60_000,
    });
    expect(unsupported.skipped, "the same reason for a newer release is a new event").toMatchObject(
      [
        { to: "0.12.0", reason: "unsupported-install" },
        { to: "0.13.0", reason: "unsupported-install" },
      ],
    );

    const shared = await skipOf({ otherRoleRunning: true });
    expect(await shared.autoUpdate()).toMatchObject({
      lastSkip: { to: "0.12.0", reason: "shared-install" },
    });

    const failing = await skipOf({ view: { ok: false, message: "network down" } });
    expect(await failing.autoUpdate()).toMatchObject({
      lastSkip: {
        to: null,
        reason: "resolve-failed",
        message: "could not resolve simlock@latest: network down",
      },
    });
    expect(failing.skipped).toEqual([
      {
        to: null,
        reason: "resolve-failed",
        message: "could not resolve simlock@latest: network down",
      },
    ]);

    for (const [config, message, closesAt] of [
      [{ auto: "latest", window: "02:00-05:00" }, "leases were held for the whole window", "05:00"],
      [{ auto: "latest" }, "leases were held all day", "00:00"],
    ] as const) {
      const held = await rig(config, undefined, { defaultTtlMs: 3 * DAY_MS, maxTtlMs: 3 * DAY_MS });
      await held.lease("holder");
      const closed = Date.parse(`2026-12-17T${closesAt}:00.000Z`);
      await advanceUntil(held.clock, () => held.clock.now() >= closed + 10 * 60_000, {
        withinMs: 2 * DAY_MS,
        stepMs: 5 * 60_000,
      });
      expect(held.skipped).toEqual([{ to: "0.12.0", reason: "busy", message }]);
      expect(held.launcher.launches).toEqual([]);
    }

    let calls = 0;
    const between = await rigFor({ otherRoleRunning: () => (calls += 1) > 1 });
    between.clock.advance(6 * 60_000);
    await flush();
    expect(between.launcher.launches).toEqual([]);
    expect(await between.autoUpdate()).toMatchObject({
      lastSkip: { reason: "shared-install" },
    });
    expect(await between.stored(), "the pending update was dropped").toEqual({});
    await expect(between.lease("next")).resolves.toMatchObject({ ok: true });
  });
  it("skips a release that cannot read its databases once, asks npm about it once, refuses no lease for it, and installs the next release that can", async () => {
    class ReleaseNpm extends FakeNpmCli {
      override async view(spec: string) {
        const tag = await super.view(spec);
        const reads = spec === "simlock@0.13.0" ? 14 : 13;
        const output = spec === "simlock@latest" ? "0.13.0" : spec.slice("simlock@".length);
        return tag.ok ? { ...tag, output, databases: { "state.db": { registry: reads } } } : tag;
      }
    }
    const npm = new ReleaseNpm({
      view: [{ ok: true, output: "" }],
      globalRoot: [{ ok: true, output: "/opt" }],
      versions: [
        { ok: true, value: ["0.11.0", "0.12.0"] },
        { ok: true, value: ["0.11.0", "0.12.0", "0.13.0"] },
      ],
      times: [
        {
          ok: true,
          value: { "0.12.0": "2026-12-11T12:00:00.000Z", "0.13.0": "2026-12-12T12:00:00.000Z" },
        },
      ],
      field: [{ ok: true, value: null }],
    });
    const worker = await rigFor({
      databases: async () => [
        { file: "state.db", ofWorker: false, parts: new Map([["registry", 14]]) },
      ],
      npm,
    });
    const hold = vi.spyOn(worker.engine.leasing, "holdForUpdateIfIdle");
    worker.clock.advance(31 * 60_000);
    await flush();

    const skip = {
      to: "0.12.0",
      reason: "database-newer",
      message:
        "simlock 0.12.0 cannot read this daemon's state.db (registry is at version 14, it reads up to 13). Nothing changed.",
    };
    expect(worker.skipped).toEqual([skip]);
    expect(await worker.autoUpdate()).toMatchObject({ halted: null, lastSkip: skip });
    expect(npm.calls.filter(({ spec }) => spec === "simlock@0.12.0")).toMatchObject([
      { method: "field" },
      { method: "view" },
    ]);
    expect(hold).not.toHaveBeenCalled();
    expect(worker.started).toEqual([]);
    expect(await worker.stored()).toEqual({});
    const leaseId = leaseIdOf(await worker.lease("agent"));
    await worker.client.request("lease.release", { leaseId });

    await advanceUntil(worker.clock, () => worker.launcher.launches.length > 0, {
      withinMs: 2 * DAY_MS,
      stepMs: 5 * 60_000,
    });
    expect(worker.launcher.launches).toMatchObject([{ to: "0.13.0" }]);
  });

  const signed = { outcome: "verified", sha512: "12".repeat(64) } as const;
  const releases = (later: readonly string[] = []) =>
    new (class extends FakeNpmCli {
      override async view(spec: string) {
        const tag = await super.view(spec);
        const version = spec === "simlock@latest" ? "0.13.0" : spec.slice("simlock@".length);
        return tag.ok ? { ...tag, output: version } : tag;
      }
    })({
      view: [{ ok: true, output: "" }],
      globalRoot: [{ ok: true, output: "/opt" }],
      versions: [
        { ok: true, value: ["0.11.0", "0.12.0"] },
        { ok: true, value: ["0.11.0", "0.12.0", ...later] },
      ],
      times: [
        {
          ok: true,
          value: { "0.12.0": "2026-12-11T12:00:00.000Z", "0.13.0": "2026-12-12T12:00:00.000Z" },
        },
      ],
      field: [{ ok: true, value: null }],
    });

  it("leaves a release alone that nobody can prove to be ours: says so once, checks it once, takes leases, and takes it after update resume or a newer one without", async () => {
    const wrong = { outcome: "not-verified", message: "npm has none" } as const;
    const check = new FakeReleaseCheck([wrong, wrong, signed]);
    const worker = await rigFor({ npm: releases(), releaseCheck: check });
    worker.clock.advance(60 * 60_000);
    await flush();

    const skip = {
      to: "0.12.0",
      reason: "not-verified",
      message:
        "simlock 0.12.0 is not proved to come from Simlock's own release workflow: npm has none. Nothing changed. It is left alone: waiting for a newer release or simlock update resume.",
    };
    expect(worker.skipped).toEqual([skip]);
    expect(await worker.autoUpdate()).toMatchObject({ halted: null, lastSkip: skip });
    expect(check.checked).toEqual(["0.12.0"]);
    expect(await worker.stored()).toMatchObject({ failed: { to: "0.12.0", notVerified: true } });
    const leaseId = leaseIdOf(await worker.lease("agent"));
    await worker.client.request("lease.release", { leaseId });
    await flush();
    expect(check.checked, "a lease that ends asks for no second check").toEqual(["0.12.0"]);

    await worker.client.request("update.resume", {});
    expect(await worker.autoUpdate()).toMatchObject({ lastSkip: null });
    worker.clock.advance(5 * 60_000);
    await flush();
    expect(worker.skipped, "still wrong after a resume is news again").toEqual([skip, skip]);
    await worker.client.request("update.resume", {});
    worker.clock.advance(5 * 60_000);
    await flush();
    expect(worker.launcher.launches).toMatchObject([{ to: "0.12.0", sha512: signed.sha512 }]);

    const newer = await rigFor({
      npm: releases(["0.13.0"]),
      releaseCheck: new FakeReleaseCheck([wrong, signed]),
    });
    await advanceUntil(newer.clock, () => newer.launcher.launches.length > 0, {
      withinMs: 2 * DAY_MS,
      stepMs: 5 * 60_000,
    });
    expect(newer.launcher.launches).toMatchObject([{ to: "0.13.0" }]);
    expect(newer.skipped).toEqual([skip]);
  });

  it("says after a restart why a release it could not prove is left alone, and does not check it again", async () => {
    const check = new FakeReleaseCheck();
    const failed = { from: "0.11.0", to: "0.12.0", stage: "installing", at: 5, notVerified: true };
    const worker = await rigFor({
      npm: releases(),
      releaseCheck: check,
      autoUpdateFile: JSON.stringify({ failed }),
    });
    worker.clock.advance(60 * 60_000);
    await flush();
    expect(worker.skipped).toEqual([
      {
        to: "0.12.0",
        reason: "not-verified",
        message:
          "0.12.0 is not proved to come from Simlock's own release workflow; waiting for a newer release or simlock update resume",
      },
    ]);
    expect(check.checked).toEqual([]);
  });

  it("takes a release it could not prove once a start finds update.verify off", async () => {
    const failed = { from: "0.11.0", to: "0.12.0", stage: "installing", at: 5, notVerified: true };
    const worker = await rigFor({
      npm: releases(),
      autoUpdateFile: JSON.stringify({ failed }),
    });
    worker.clock.advance(5 * 60_000);
    await expect.poll(() => worker.launcher.launches).toMatchObject([{ to: "0.12.0" }]);
    expect(worker.skipped).toEqual([]);
  });

  it("tries a release again that could not be checked, not at each tick or lease but a quarter of an hour later or at update now, and checks one it proved no second time while leases hold it back", async () => {
    const down = { outcome: "unavailable", message: "registry.npmjs.org did not answer" } as const;
    const check = new FakeReleaseCheck([down, down, down, signed]);
    const worker = await rigFor({ npm: releases(), releaseCheck: check });
    const checks = () => check.checked.length;
    worker.clock.advance(5 * 60_000);
    await flush();
    expect(checks()).toBe(1);
    worker.clock.advance(10 * 60_000);
    await flush();
    const leaseId = leaseIdOf(await worker.lease("agent"));
    await worker.client.request("lease.release", { leaseId });
    await flush();
    expect(checks()).toBe(1);
    worker.clock.advance(5 * 60_000);
    await flush();
    expect(checks()).toBe(2);
    expect(worker.skipped).toMatchObject([{ to: "0.12.0", reason: "resolve-failed" }]);
    expect(await worker.stored(), "it is not remembered as failed").toEqual({});

    await worker.client.request("update.now", {});
    worker.clock.advance(5 * 60_000);
    await flush();
    expect(checks()).toBe(3);

    const holder = leaseIdOf(await worker.lease("holder"));
    worker.clock.advance(60 * 60_000);
    await flush();
    expect(checks()).toBe(4);
    await worker.client.request("lease.release", { leaseId: holder });
    await expect.poll(() => worker.launcher.launches).toMatchObject([{ sha512: signed.sha512 }]);
    expect(checks()).toBe(4);
  });

  it("shows what an automatic update finished when the daemon starts, and holds back a release that failed", async () => {
    const finished = await rigFor({
      autoUpdateFile: JSON.stringify({ pending: { from: "0.10.0", to: "0.11.0", at: 5 } }),
    });
    const lastUpdate = { from: "0.10.0", to: "0.11.0", at: NOW };
    expect(await finished.autoUpdate()).toMatchObject({ lastUpdate });
    expect(await finished.stored()).toEqual({ lastUpdate });

    const pending = JSON.stringify({ pending: { from: "0.11.0", to: "0.12.0", at: 5 } });
    const rolledBack = JSON.stringify({
      stage: "restarting",
      from: "0.11.0",
      to: "0.12.0",
      message: "did not start",
      at: 9,
    });
    for (const [file, stage] of [
      [{ autoUpdateFile: pending, resultFile: rolledBack }, "restarting"],
      [{ autoUpdateFile: pending }, "installing"],
    ] as const) {
      const failed = await rigFor(file);
      failed.clock.advance(11 * 60_000);
      await flush();
      failed.clock.advance(60 * 60_000);
      await flush();
      expect(failed.launcher.launches, "no launch of the release that failed").toEqual([]);
      expect(failed.skipped).toEqual([
        {
          to: "0.12.0",
          reason: "failed-before",
          message: `0.12.0 failed before (${stage}); waiting for a newer release or simlock update resume`,
        },
      ]);
      expect(await failed.stored()).toEqual({
        failed: { from: "0.11.0", to: "0.12.0", stage, at: NOW },
      });
    }

    const remembered = await rigFor({
      autoUpdateFile: JSON.stringify({
        failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 5 },
      }),
    });
    remembered.clock.advance(11 * 60_000);
    await flush();
    expect(remembered.launcher.launches, "a failure kept from an earlier run").toEqual([]);
    expect(remembered.skipped).toMatchObject([{ to: "0.12.0", reason: "failed-before" }]);

    const sink = new MemoryLogSink();
    const damaged = await rigFor({
      autoUpdateFile: "{ not json",
      logger: new JsonLinesLogger({ clock: new FakeClock(NOW), level: "warn", sink }),
    });
    expect(await damaged.autoUpdate()).toMatchObject({ lastUpdate: null });
    await advanceUntil(damaged.clock, () => damaged.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(
      sink.records.filter((record) => record.message === "Could not read auto-update.json"),
      "a damaged file is one warning",
    ).toHaveLength(1);

    const unreadable = await rigFor({ autoUpdateFile: new Error("EACCES") });
    await advanceUntil(unreadable.clock, () => unreadable.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(
      unreadable.launcher.launches,
      "a file that cannot be read is as good as none",
    ).toHaveLength(1);

    const older = await rigFor({
      autoUpdateFile: JSON.stringify({
        failed: { from: "0.10.0", to: "0.12.0", stage: "installing", at: 5 },
      }),
    });
    expect(await older.stored(), "a start on another version drops the failure").toEqual({});
    await advanceUntil(older.clock, () => older.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(
      older.launcher.launches,
      "a failure recorded on another version holds nothing back",
    ).toHaveLength(1);

    const refused = await rigFor({
      launcher: new FakeUpdaterLauncher({
        lines: [JSON.stringify({ failed: { stage: "installing", message: "npm failed" } })],
        exit: 1,
      }),
    });
    await advanceUntil(refused.clock, () => refused.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    await flush();
    expect(await refused.stored(), "S1 has the failure at once, and no pending").toEqual({
      failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: refused.clock.now() },
    });
    refused.clock.advance(60 * 60_000);
    await flush();
    expect(refused.launcher.launches, "the release that failed is not tried again").toHaveLength(1);
  });

  it("keeps the update pending while the updater of the daemon before it still runs, and remembers how that one ended", async () => {
    const pending = { from: "0.11.0", to: "0.12.0", at: 5 };
    const updater = liveUpdaterOf("worker");
    const again = await rigFor({ autoUpdateFile: JSON.stringify({ pending }), updater });
    again.clock.advance(11 * 60_000);
    await flush();
    expect(await again.stored(), "neither done nor failed yet").toEqual({ pending });
    expect(again.launcher.launches, "no second updater beside it").toEqual([]);
    expect(again.skipped).toEqual([]);

    await again.updateFilesystem.writeFileAtomic(
      "/data/update-result.json",
      JSON.stringify({
        stage: "installing",
        from: "0.11.0",
        to: "0.12.0",
        message: "npm failed",
        at: 9,
      }),
    );
    updater.supervisor.markDead(555);
    again.clock.advance(2_000);
    await flush();
    expect(await again.stored()).toEqual({
      failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: again.clock.now() },
    });
    again.clock.advance(11 * 60_000);
    await flush();
    expect(again.launcher.launches).toEqual([]);
    expect(again.skipped).toMatchObject([{ to: "0.12.0", reason: "failed-before" }]);
  });

  it("remembers a release that was rolled back at restarting when its updater still runs as the old version starts again", async () => {
    const updater = liveUpdaterOf("worker");
    const back = await rigFor({
      autoUpdateFile: JSON.stringify({ pending: { from: "0.11.0", to: "0.12.0", at: 5 } }),
      resultFile: JSON.stringify({
        stage: "restarting",
        from: "0.11.0",
        to: "0.12.0",
        message: "0.12.0 did not start: health failed",
        at: 9,
      }),
      updater,
    });
    updater.supervisor.markDead(555);
    back.clock.advance(2_000);
    await flush();
    expect(await back.stored()).toEqual({
      failed: { from: "0.11.0", to: "0.12.0", stage: "restarting", at: back.clock.now() },
    });
  });

  it("starts no update over a newer version that was installed by hand, and logs that once", async () => {
    const sink = new MemoryLogSink();
    const byHand = await rigFor({
      logger: new JsonLinesLogger({ clock: new FakeClock(NOW), level: "info", sink }),
    });
    const packageFile = "/opt/simlock/package.json";
    const holds = vi.spyOn(byHand.engine.leasing, "holdForUpdateIfIdle");
    await byHand.updateFilesystem.writeFileAtomic(packageFile, '{"version":"0.13.0"}');
    byHand.clock.advance(11 * 60_000);
    await flush();
    byHand.clock.advance(60 * 60_000);
    await flush();
    expect(byHand.launcher.launches).toEqual([]);
    expect(holds, "no request is refused for it").not.toHaveBeenCalled();
    expect(sink.records.filter((record) => record.message.includes("0.13.0"))).toHaveLength(1);

    await byHand.updateFilesystem.writeFileAtomic(packageFile, "{ not json");
    await advanceUntil(byHand.clock, () => byHand.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(byHand.launcher.launches, "a file that says nothing holds nothing back").toMatchObject([
      { to: "0.12.0" },
    ]);
  });

  it.each(["component install", "nuke"] as const)(
    "waits while an operator's %s runs, then starts at the next tick",
    async (work) => {
      const driver = new FakeDriver({
        availableOsVersions: ["26.5"],
        clock: new FakeClock(NOW),
        platform: "ios",
      });
      const worker = await rigFor({ driver });
      const operator = await createClient(worker.socketPath);
      await hello(operator);
      const gate = deferred<void>();
      const begun = deferred<void>();
      let running: Promise<unknown>;
      if (work === "nuke") {
        vi.spyOn(worker.engine.core.seedSettler, "holdWhile").mockImplementationOnce(
          async (run) => {
            begun.resolve();
            await gate.promise;
            return run();
          },
        );
        running = operator.request("nuke.run", {});
      } else {
        driver.holdInstalls();
        worker.eventBus.subscribe("component.install-started", () => begun.resolve());
        void gate.promise.then(() => driver.releaseInstalls());
        running = operator.request("component.install", { platform: "ios", version: "27.0" });
      }
      await begun.promise;
      worker.clock.advance(6 * 60_000);
      await flush();
      expect(worker.launcher.launches, `the ${work} still runs`).toEqual([]);
      gate.resolve();
      await expect(running).resolves.toMatchObject({ ok: true });
      worker.clock.advance(5 * 60_000);
      await expect.poll(() => worker.launcher.launches.length).toBe(1);
    },
  );

  it("does not call an update done before its updater accepts the new version: rolled back, the old version remembers the failure and launches the release no more", async () => {
    const pending = { from: "0.11.0", to: "0.12.0", at: 5 };
    const updater = liveUpdaterOf("worker");
    const next = await rigFor({
      autoUpdateFile: JSON.stringify({ pending }),
      version: "0.12.0",
      updater,
    });
    next.clock.advance(60_000);
    await flush();
    expect(await next.stored(), "the new version runs, its updater has not accepted it").toEqual({
      pending,
    });
    expect(await next.autoUpdate()).toMatchObject({ lastUpdate: null });

    const back = await rigFor({
      autoUpdateFile: JSON.stringify(await next.stored()),
      resultFile: JSON.stringify({
        stage: "restarting",
        from: "0.11.0",
        to: "0.12.0",
        message: "0.12.0 did not start: health failed",
        at: 9,
      }),
    });
    back.clock.advance(60 * 60_000);
    await flush();
    expect(back.launcher.launches, "the release that was rolled back").toEqual([]);
    expect(back.skipped).toMatchObject([{ to: "0.12.0", reason: "failed-before" }]);
    expect(await back.autoUpdate()).toMatchObject({ lastUpdate: null });

    updater.supervisor.markDead(555);
    next.clock.advance(2_000);
    await flush();
    const lastUpdate = { from: "0.11.0", to: "0.12.0", at: next.clock.now() };
    expect(await next.stored(), "accepted, once its updater has ended").toEqual({ lastUpdate });
  });

  it("waits, and remembers no failure, while the gateway's updater holds the install", async () => {
    const updater = liveUpdaterOf("gateway");
    const beside = await rigFor({ updater });
    beside.clock.advance(11 * 60_000);
    await flush();
    expect(beside.launcher.launches).toEqual([]);
    expect(await beside.stored()).toEqual({});
    const leased = await beside.lease("agent");
    expect(leased, "the hold went back").toMatchObject({ ok: true });
    await beside.client.request("lease.release", { leaseId: leaseIdOf(leased) });

    updater.supervisor.markDead(555);
    await advanceUntil(beside.clock, () => beside.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(beside.launcher.launches).toMatchObject([{ to: "0.12.0" }]);
  });

  it("makes one launch when a tick and a lease end overlap", async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // why: a failed updater gives the hold back, so only the running attempt keeps a second one from launching.
    const overlapped = await rigFor({
      npm: new GatedNpm(gate),
      launcher: new FakeUpdaterLauncher({
        lines: [JSON.stringify({ failed: { stage: "installing", message: "npm failed" } })],
        exit: 1,
      }),
    });
    overlapped.clock.advance(5 * 60_000);
    await flush();
    const granted = leaseIdOf(await overlapped.lease("holder"));
    await overlapped.client.request("lease.release", { leaseId: granted });
    await flush();
    open();
    await expect.poll(() => overlapped.launcher.launches.length).toBe(1);
    await flush();
    expect(overlapped.launcher.launches).toHaveLength(1);
    expect(overlapped.started).toHaveLength(1);
  });

  it.each(["the final install check", "the pending write"] as const)(
    "abandons the automatic update and admits a renewable lease when the window closes during %s",
    async (stage) => {
      const gate = deferred<void>();
      const pendingWritten = deferred<void>();
      const npm = new GatedNpm(gate.promise, 2);
      const worker = await rig(
        { auto: "latest", window: "12:00-12:05" },
        undefined,
        { defaultTtlMs: 600_000 },
        stage === "the final install check" ? { npm } : {},
      );
      if (stage === "the pending write") {
        const write = worker.updateFilesystem.writeFileAtomic.bind(worker.updateFilesystem);
        worker.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
          await write(path, contents, options);
          if (path === "/data/auto-update.json" && String(contents).includes('"pending"')) {
            pendingWritten.resolve();
            await gate.promise;
          }
        };
      }
      const holder = leaseIdOf(await worker.lease("holder"));
      worker.clock.advance(5 * 60_000 - 1_000);
      try {
        await expect(
          worker.client.request("lease.release", { leaseId: holder }),
        ).resolves.toMatchObject({
          ok: true,
        });
        await (stage === "the final install check" ? npm.entered.promise : pendingWritten.promise);
        expect(worker.clock.now()).toBe(Date.parse("2026-12-16T12:04:59.000Z"));
        expect(worker.launcher.launches).toEqual([]);
        expect(worker.started).toEqual([]);
        worker.clock.advance(2_000);
        expect(worker.clock.now()).toBe(Date.parse("2026-12-16T12:05:01.000Z"));
      } finally {
        gate.resolve();
      }
      await flush();

      expect(worker.launcher.launches, "no launch after the window closed").toEqual([]);
      expect(worker.started, "no start event after the window closed").toEqual([]);
      expect(await worker.stored()).toEqual({});
      const next = await worker.lease("next");
      expect(next).toMatchObject({ ok: true });
      const leaseId = leaseIdOf(next);
      await expect(worker.client.request("lease.renew", { leaseId })).resolves.toMatchObject({
        ok: true,
        payload: { id: leaseId },
      });
    },
  );

  it("stops ticking and launches nothing once the daemon is stopping or stopped", async () => {
    for (const [mode, gatedCall] of [
      ["stopped", 1],
      ["stopping", 1],
      ["stopped", 2],
      ["stopping", 2],
    ] as const) {
      const where = `${mode}, held at install check ${gatedCall}`;
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let finish = (): void => undefined;
      const settled = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const stopping = await rigFor({
        npm: new GatedNpm(gate, gatedCall),
        ...(mode === "stopping" ? { settle: () => settled } : {}),
      });
      stopping.clock.advance(5 * 60_000);
      await flush();
      const stopped = stopping.daemon.stop("test");
      if (mode === "stopped") await stopped;
      else await flush();
      const timers = stopping.clock.pendingTimerCount;
      open();
      await flush();
      expect(stopping.launcher.launches, `no launch while ${where}`).toEqual([]);
      expect(stopping.clock.pendingTimerCount, "the tick did not arm its next run").toBe(timers);
      finish();
      await stopped;
      expect(await stopping.stored(), `nothing a crash would read, ${where}`).toEqual({});
      stopping.clock.advance(DAY_MS);
      await flush();
      expect(stopping.launcher.launches).toEqual([]);
    }

    let release = (): void => undefined;
    const writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let released = (): void => undefined;
    const dropGate = new Promise<void>((resolve) => {
      released = resolve;
    });
    const order: string[] = [];
    const writing = await rigFor({
      settle: async () => {
        order.push("settled");
      },
    });
    const write = writing.updateFilesystem.writeFileAtomic.bind(writing.updateFilesystem);
    writing.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
      if (path === "/data/auto-update.json") {
        if (String(contents).includes("pending")) await writeGate;
        else await dropGate;
      }
      await write(path, contents, options);
      if (path === "/data/auto-update.json" && !String(contents).includes("pending")) {
        order.push("take-back landed");
      }
    };
    writing.clock.advance(5 * 60_000);
    await flush();
    const stoppedWriting = writing.daemon.stop("test");
    await flush();
    release();
    await flush();
    await flush();
    expect(order, "the stop does not settle while the take-back is held").toEqual([]);
    expect(
      await writing.stored(),
      "pending is still on disk until the take-back lands",
    ).toHaveProperty("pending");
    expect(promiseState(stoppedWriting).state, "the stop waits for the take-back of pending").toBe(
      "pending",
    );
    released();
    await stoppedWriting;
    expect(order, "the stop settles only after the take-back landed").toEqual([
      "take-back landed",
      "settled",
    ]);
    expect(await writing.stored(), "a stop during the write of pending takes it back").toEqual({});
    expect(writing.launcher.launches).toEqual([]);
  });

  it("starts no second updater while a manual update or a restart runs", async () => {
    for (const [name, operation] of [
      ["a manual update", "daemon.update"],
      ["a restart", "daemon.restart"],
    ] as const) {
      const running = await rigFor({});
      await running.client.request(operation, {});
      expect(running.launcher.launches, `${name} launched its updater`).toHaveLength(1);
      running.clock.advance(60 * 60_000);
      await flush();
      expect(running.launcher.launches, `the ticks during ${name}`).toHaveLength(1);
      expect(running.started.map((start) => (start as { automatic: boolean }).automatic)).toEqual(
        name === "a manual update" ? [false] : [],
      );
    }
  });

  it("preserves a stored failure and admits a lease when npm falls back to an older patch, then allows a newer patch", async () => {
    const failed = { from: "0.12.0", to: "0.12.2", stage: "installing", at: 5 };
    const published = {
      "0.12.1": "2026-12-10T12:00:00.000Z",
      "0.12.2": "2026-12-11T12:00:00.000Z",
    };
    const start = (npm: FakeNpmCli) =>
      rig({ auto: "patch" }, undefined, undefined, {
        version: "0.12.0",
        autoUpdateFile: JSON.stringify({ failed }),
        npm,
      });
    const fallback = await start(
      new FakeNpmCli({
        view: [{ ok: true, output: "0.12.2" }],
        versions: [{ ok: true, value: Object.keys(published) }],
        times: [{ ok: true, value: published }],
        field: [
          { ok: true, value: "withdrawn" },
          { ok: true, value: null },
        ],
        globalRoot: [{ ok: true, output: "/opt" }],
      }),
    );
    const writes = vi.spyOn(fallback.updateFilesystem, "writeFileAtomic");
    fallback.clock.advance(5 * 60_000);
    await flush();
    expect(fallback.launcher.launches, "no launch of an older patch").toEqual([]);
    expect(writes.mock.calls.filter(([path]) => path === "/data/auto-update.json")).toEqual([]);
    expect(await fallback.stored()).toEqual({ failed });
    expect(fallback.skipped).toEqual([
      {
        to: "0.12.1",
        reason: "failed-before",
        message:
          "0.12.2 failed before (installing); waiting for a newer release or simlock update resume",
      },
    ]);
    await expect(fallback.lease("next")).resolves.toMatchObject({ ok: true });

    const newer = await start(
      npmWith({ ...published, "0.12.3": "2026-12-12T12:00:00.000Z" }, "0.12.3"),
    );
    newer.clock.advance(5 * 60_000);
    await flush();
    expect(newer.launcher.launches).toMatchObject([{ from: "0.12.0", to: "0.12.3" }]);
  });

  it("reads auto-update.json before it acts, even when the update result file cannot be read", async () => {
    const failed = JSON.stringify({
      failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 5 },
    });
    for (const [name, resultFile] of [
      ["the start is still converging", undefined],
      ["the result file is unreadable", new Error("EIO")],
    ] as const) {
      let open = (): void => undefined;
      const converged = new Promise<void>((resolve) => {
        open = resolve;
      });
      const launcher = new FakeUpdaterLauncher();
      const clock = new FakeClock(NOW);
      const harness = await createHarness({
        clock,
        start: false,
        converge: () => converged,
        config: { update: { auto: "latest" } },
        update: {
          npm: npmFor({}),
          launcher,
          version: "0.11.0",
          localMinuteOfDay: utcMinuteOfDay,
          autoUpdateFile: failed,
          ...(resultFile === undefined ? {} : { resultFile }),
        },
      });
      const skipped: unknown[] = [];
      harness.eventBus.subscribe("daemon.update-skipped", (envelope) => {
        skipped.push(envelope.payload);
      });
      const starting = harness.daemon.start();
      await flush();
      harness.eventBus.emit("lease.released", eventPayload("lease.released"), "test");
      await flush();
      expect(launcher.launches, `a lease ended while ${name}`).toEqual([]);
      open();
      await starting;
      clock.advance(5 * 60_000);
      await flush();
      expect(launcher.launches, `the release that failed, ${name}`).toEqual([]);
      expect(skipped).toMatchObject([{ to: "0.12.0", reason: "failed-before" }]);
    }
  });

  it.each(["settles", "throws"] as const)(
    "starts no automatic update while the write that forgets a stale failure is open, and starts one once that write %s",
    async (ending) => {
      // why: a failure recorded by an update from another version is stale at this start, so the start writes the file back without it.
      const stale = JSON.stringify({
        failed: { from: "0.10.0", to: "0.12.0", stage: "installing", at: 5 },
      });
      const writing = deferred<void>();
      const written = deferred<void>();
      const launcher = new FakeUpdaterLauncher();
      const clock = new FakeClock(NOW);
      const harness = await createHarness({
        clock,
        start: false,
        config: { update: { auto: "latest" } },
        update: {
          npm: npmFor({}),
          launcher,
          version: "0.11.0",
          localMinuteOfDay: utcMinuteOfDay,
          autoUpdateFile: stale,
        },
      });
      const write = harness.updateFilesystem.writeFileAtomic.bind(harness.updateFilesystem);
      let gated = true;
      harness.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
        if (path === "/data/auto-update.json" && gated) {
          gated = false;
          written.resolve();
          await writing.promise;
          if (ending === "throws") throw new Error("EIO");
        }
        await write(path, contents, options);
      };
      const starting = harness.daemon.start().catch(() => undefined);
      await written.promise;
      harness.eventBus.emit("lease.released", eventPayload("lease.released"), "test");
      clock.advance(5 * 60_000);
      await flush();
      expect(launcher.launches, "an attempt ran while the write was open").toEqual([]);

      writing.resolve();
      await starting;
      harness.eventBus.emit("lease.released", eventPayload("lease.released"), "test");
      await expect.poll(() => launcher.launches.length).toBe(1);
    },
  );

  it("clears a busy round once a later attempt takes the hold, so its round end says nothing", async () => {
    let calls = 0;
    const held = await rig(
      { auto: "latest" },
      undefined,
      { defaultTtlMs: 3 * DAY_MS, maxTtlMs: 3 * DAY_MS },
      { otherRoleRunning: () => (calls += 1) > 2 },
    );
    const holder = leaseIdOf(await held.lease("holder"));
    held.clock.advance(6 * 60_000);
    await flush();
    expect(held.skipped, "a lease is held, and the busy skip waits for the round's end").toEqual(
      [],
    );
    await held.client.request("lease.release", { leaseId: holder });
    await expect.poll(() => held.skipped.length).toBe(1);
    const midnight = Date.parse("2026-12-17T00:00:00.000Z");
    await advanceUntil(held.clock, () => held.clock.now() >= midnight + 10 * 60_000, {
      withinMs: 2 * DAY_MS,
      stepMs: 5 * 60_000,
    });
    expect(held.skipped).toMatchObject([{ to: "0.12.0", reason: "shared-install" }]);
    expect(held.launcher.launches).toEqual([]);
  });

  it.each([
    ["the log takes the warning", false],
    ["the log write fails too", true],
  ])(
    "goes on when auto-update.json cannot be written after a failed update, releasing the hold and announcing the failure: %s",
    async (_name, logFails) => {
      const sink = new MemoryLogSink();
      const record = sink.write.bind(sink);
      sink.write = (line) => {
        record(line);
        if (logFails && line.includes("Could not write auto-update.json")) {
          throw new Error("no space left on device");
        }
      };
      const failing = await rigFor({
        launcher: new FakeUpdaterLauncher({
          lines: [JSON.stringify({ failed: { stage: "installing", message: "npm failed" } })],
          exit: 1,
        }),
        logger: new JsonLinesLogger({ clock: new FakeClock(NOW), level: "warn", sink }),
      });
      const announced: unknown[] = [];
      failing.eventBus.subscribe("daemon.update-failed", (envelope) => {
        announced.push(envelope.payload);
      });
      const write = failing.updateFilesystem.writeFileAtomic.bind(failing.updateFilesystem);
      failing.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
        if (contents.includes('"failed"')) throw new Error("no space left on device");
        return write(path, contents, options);
      };
      await advanceUntil(failing.clock, () => announced.length > 0, {
        withinMs: DAY_MS,
        stepMs: 60_000,
      });
      expect(announced).toMatchObject([
        { stage: "installing", from: "0.11.0", to: "0.12.0", message: "npm failed" },
      ]);
      expect(
        sink.records.filter((record) => record.message === "Could not write auto-update.json"),
      ).toHaveLength(1);
      await expect(failing.lease("next")).resolves.toMatchObject({ ok: true });
    },
  );

  it("writes no pending with a pause that follows a failed pending write, so the next start reads no failure", async () => {
    const failing = await rigFor({});
    const write = failing.updateFilesystem.writeFileAtomic.bind(failing.updateFilesystem);
    let refusals = 0;
    failing.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
      if (contents.includes('"pending"') && refusals === 0) {
        refusals += 1;
        throw new Error("no space left on device");
      }
      return write(path, contents, options);
    };
    await advanceUntil(failing.clock, () => refusals > 0, { withinMs: DAY_MS, stepMs: 60_000 });
    await flush();
    await failing.client.request("update.pause", {});

    expect(failing.launcher.launches).toEqual([]);
    expect(await failing.stored()).toEqual({ paused: true });
  });

  it("tries again at later ticks and keeps taking leases when the pending write and the log write both fail", async () => {
    const sink = new MemoryLogSink();
    const record = sink.write.bind(sink);
    sink.write = (line) => {
      record(line);
      if (line.includes("The automatic update failed to start")) {
        throw new Error("no space left on device");
      }
    };
    const failing = await rigFor({
      logger: new JsonLinesLogger({ clock: new FakeClock(NOW), level: "warn", sink }),
    });
    const write = failing.updateFilesystem.writeFileAtomic.bind(failing.updateFilesystem);
    let full = true;
    failing.updateFilesystem.writeFileAtomic = async (path, contents, options) => {
      if (full && contents.includes('"pending"')) throw new Error("no space left on device");
      return write(path, contents, options);
    };
    const failures = () =>
      sink.records.filter((entry) => entry.message === "The automatic update failed to start");
    await advanceUntil(failing.clock, () => failures().length > 1, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    const granted = await failing.lease("next");
    expect(granted, "each failed attempt gave its hold back").toMatchObject({ ok: true });
    await failing.client.request("lease.release", { leaseId: leaseIdOf(granted) });
    full = false;
    await advanceUntil(failing.clock, () => failing.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(failing.launcher.launches).toMatchObject([{ from: "0.11.0", to: "0.12.0" }]);
  });
});
