import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { EventBus, type EventName } from "../bus/index.js";
import { createEventHistory, type HistoryProjectionDefinition } from "../history/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { NodeFilesystem } from "../ports/filesystem/index.js";
import type { Logger } from "../ports/logging/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { NodeSqliteOpener, type SqliteDatabase } from "../ports/storage/index.js";
import { openStateDatabase, type StateDatabase } from "../state/index.js";
import { historyRelayCursor, relayCursorsOwner, stateRelayCursors } from "./index.js";

// why: `relay-cursors.ts` is reached only through `GatewayService` for the link's half; its two stores are read through `index.ts` here, over a real `state.db` and a real `history.db`.

const directories: string[] = [];
const open: Array<{ close(): void | Promise<void> }> = [];

afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "simlock-relay-cursors-"));
  directories.push(path);
  return path;
}

async function stateDatabase(dataDirectory: string): Promise<StateDatabase> {
  const state = await openStateDatabase({
    dataDirectory,
    filesystem: new NodeFilesystem(),
    logger: new NoopLogger(),
    oldFiles: [],
    owners: [relayCursorsOwner],
    sqlite: new NodeSqliteOpener(),
    upgradeStep: "",
  });
  open.push(state);
  return state;
}

class RecordingErrors extends NoopLogger {
  readonly errors: string[] = [];
  override error(message: string): void {
    this.errors.push(message);
  }
  override child(): Logger {
    return this;
  }
}

function historyOver(
  dataDirectory: string,
  projections: readonly HistoryProjectionDefinition[] = [],
  limits: { readonly now: number; readonly retention: number } = {
    now: 1_000,
    retention: Number.MAX_SAFE_INTEGER,
  },
) {
  const bus = new EventBus(new FakeClock(1_000));
  const history = createEventHistory({
    bus,
    clock: new FakeClock(limits.now),
    config: { maxBytes: Number.MAX_SAFE_INTEGER, retention: limits.retention },
    dataDirectory,
    filesystem: new NodeFilesystem(),
    logger: new NoopLogger(),
    projectionOptions: { fleet: false, metricsRetentionMs: Number.MAX_SAFE_INTEGER },
    projections,
    sqlite: new NodeSqliteOpener(),
  });
  open.push({ close: () => history.stop() });
  const relay = (workerId: string, event: string, n: number) =>
    bus.republish({
      event: event as EventName,
      id: `evt_${n}`,
      module: "wait-queue",
      payload: { workerId } as never,
      timestamp: n * 10,
    });
  return { bus, history, relay };
}

describe("the relay cursor stores", () => {
  it("read answers this run's cursor, else the worker's state.db row, else the newest relayed event the history holds, and nothing when none exists", async () => {
    const dataDirectory = await directory();
    const rig = historyOver(dataDirectory);
    const state = await stateDatabase(dataDirectory);
    await rig.history.start();
    const fallback = vi.fn(historyRelayCursor(rig.history));
    const cursors = stateRelayCursors({
      database: state.database,
      fallback,
      historyWriting: () => true,
    });

    expect(await cursors.read("wrk_1")).toBeUndefined();

    rig.relay("wrk_1", "queue.changed", 1);
    rig.relay("wrk_1", "capacity.changed", 2);
    rig.relay("wrk_1", "worker.disconnected", 3);
    rig.relay("wrk_1", "worker.connected", 4);
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_2", timestamp: 20 });

    for (let n = 5; n < 154; n += 1) rig.relay("wrk_1", "worker.connected", n);
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_2", timestamp: 20 });
    expect(await cursors.read("wrk_2")).toBeUndefined();

    rig.relay("wrk_1", "queue.changed", 200);
    state.database
      .prepare("INSERT INTO relay_cursors (worker_id, event_id, timestamp) VALUES (?, ?, ?)")
      .run("wrk_1", "evt_row", 5);
    fallback.mockClear();
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_row", timestamp: 5 });
    expect(fallback).not.toHaveBeenCalled();

    cursors.record("wrk_1", { id: "evt_run", timestamp: 9 });
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_run", timestamp: 9 });
  });

  it("the history fallback waits for the file to open, does not wait for a rebuild, and answers nothing from a history that is not writing", async () => {
    const dataDirectory = await directory();
    const rebuilding: HistoryProjectionDefinition = {
      check: () => false,
      create: () => ({ apply: () => undefined, prune: () => undefined, rebuild: () => undefined }),
      migrations: [],
      name: "rebuilding",
      version: 0,
    };
    const rig = historyOver(dataDirectory, [rebuilding]);
    rig.relay("wrk_1", "queue.changed", 1);
    const found = historyRelayCursor(rig.history)("wrk_1");
    let answered = false;
    void found.then(() => {
      answered = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);

    let started = false;
    const starting = rig.history.start().then(() => {
      started = true;
    });
    expect(await found).toEqual({ id: "evt_1", timestamp: 10 });
    expect(started).toBe(false);
    await starting;

    await rig.history.stop();
    expect(await historyRelayCursor(rig.history)("wrk_1")).toBeUndefined();

    const answersAtOnce = async (pending: Promise<unknown>) =>
      Promise.race([
        pending.then(() => "answered"),
        new Promise<string>((resolve) => setImmediate(() => resolve("waiting"))),
      ]);
    const stoppedFirst = historyOver(await directory());
    const beforeStop = historyRelayCursor(stoppedFirst.history)("wrk_1");
    await stoppedFirst.history.stop();
    expect(await answersAtOnce(beforeStop)).toBe("answered");
    expect(await beforeStop).toBeUndefined();

    const refusedDirectory = await directory();
    const versioned = (version: number): HistoryProjectionDefinition => ({
      check: () => true,
      create: () => ({ apply: () => undefined, prune: () => undefined, rebuild: () => undefined }),
      migrations: [],
      name: "versioned",
      version,
    });
    const written = historyOver(refusedDirectory, [versioned(1)]);
    await written.history.start();
    await written.history.stop();
    const refused = historyOver(refusedDirectory, [versioned(0)]);
    const refusedStart = refused.history.start();
    const refusedFallback = historyRelayCursor(refused.history)("wrk_1");
    await expect(refusedStart).rejects.toThrow();
    expect(await answersAtOnce(refusedFallback)).toBe("answered");
    expect(await refusedFallback).toBeUndefined();
  });

  it("a cursor row outlives a reopen and a history prune, is written only while the history writes, and a failed read or write logs one error and leaves the relay going", async () => {
    const dataDirectory = await directory();
    let writing = true;
    const first = await stateDatabase(dataDirectory);
    const cursors = stateRelayCursors({ database: first.database, historyWriting: () => writing });
    cursors.record("wrk_1", { id: "evt_0", timestamp: 5 });
    cursors.record("wrk_1", { id: "evt_1", timestamp: 10 });
    writing = false;
    cursors.record("wrk_1", { id: "evt_2", timestamp: 20 });
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_2", timestamp: 20 });
    first.close();

    const reopened = await stateDatabase(dataDirectory);
    const afterRestart = stateRelayCursors({
      database: reopened.database,
      historyWriting: () => true,
    });
    expect(await afterRestart.read("wrk_1")).toEqual({ id: "evt_1", timestamp: 10 });

    const logger = new RecordingErrors();
    let broken = true;
    const failing = {
      prepare: (sql: string) => {
        if (broken) throw new Error("disk is full");
        return reopened.database.prepare(sql);
      },
    } as unknown as SqliteDatabase;
    const guarded = stateRelayCursors({
      database: failing,
      fallback: async () => ({ id: "evt_history", timestamp: 7 }),
      historyWriting: () => true,
      logger,
    });
    guarded.record("wrk_2", { id: "evt_3", timestamp: 30 });
    guarded.record("wrk_2", { id: "evt_4", timestamp: 40 });
    expect(logger.errors).toHaveLength(2);
    expect(await guarded.read("wrk_3")).toEqual({ id: "evt_history", timestamp: 7 });
    expect(logger.errors).toHaveLength(3);
    const brokenHistory = stateRelayCursors({
      database: reopened.database,
      fallback: async () => {
        throw new Error("history gone");
      },
      historyWriting: () => true,
      logger,
    });
    expect(await brokenHistory.read("wrk_9")).toBeUndefined();
    expect(logger.errors).toHaveLength(4);

    broken = false;
    guarded.record("wrk_2", { id: "evt_5", timestamp: 50 });
    expect(logger.errors).toHaveLength(4);
    const last = stateRelayCursors({ database: reopened.database, historyWriting: () => true });
    expect(await last.read("wrk_2")).toEqual({ id: "evt_5", timestamp: 50 });

    const prunedDirectory = await directory();
    const pruned = historyOver(prunedDirectory, [], { now: 1_000_000, retention: 100 });
    const prunedState = await stateDatabase(prunedDirectory);
    pruned.relay("wrk_1", "queue.changed", 1);
    stateRelayCursors({ database: prunedState.database, historyWriting: () => true }).record(
      "wrk_1",
      { id: "evt_1", timestamp: 10 },
    );
    await pruned.history.start();
    expect(await historyRelayCursor(pruned.history)("wrk_1")).toBeUndefined();
    const afterPrune = stateRelayCursors({
      database: prunedState.database,
      fallback: historyRelayCursor(pruned.history),
      historyWriting: () => true,
    });
    expect(await afterPrune.read("wrk_1")).toEqual({ id: "evt_1", timestamp: 10 });
  });
});
