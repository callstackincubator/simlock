import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "../bus/index.js";
import { SimlockError } from "../admin/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { MemoryEndedLeaseIds, memoryRelayCursors } from "./index.js";
import { FleetIndexUpkeep } from "./fleet-index-upkeep.js";
import { FleetLeaseIndex } from "./lease-index.js";
import { GatewayOwnerRoutedFacts, type OwnerRoutedFact } from "./owner-routed-facts.js";
import { fleet, RecordingLogger } from "./test-service.js";
import { catalogFixture, ScriptedWorkerClient, statusFixture } from "./test-support.js";
import { WORKER_CALL_TIMEOUT_MS, type WorkerLink } from "./worker-link.js";

function workerEvent(n: number, event = "queue.changed"): EventEnvelope {
  return {
    event,
    id: `evt_${n}`,
    module: "wait-queue",
    payload: { depth: n },
    seq: n,
    timestamp: n * 10,
  } as unknown as EventEnvelope;
}

const numbered = (from: number, to: number): EventEnvelope[] =>
  Array.from({ length: to - from + 1 }, (_, index) => workerEvent(from + index));

async function connectWithCursor(
  log: readonly EventEnvelope[],
  cursor: number | { readonly id: string; readonly timestamp: number },
) {
  const harness = fleet({
    relayCursors: memoryRelayCursors({
      wrk_1: typeof cursor === "number" ? { id: `evt_${cursor}`, timestamp: cursor * 10 } : cursor,
    }),
  });
  await harness.service.start();
  const worker = new ScriptedWorkerClient();
  worker.replayLog.push(...log);
  await harness.join("wrk_1", worker);
  await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
  const workerIds = new Set(log.map((event) => event.id));
  const relayed = harness.events.filter((event) => workerIds.has(event.id));
  await harness.service.stop();
  return relayed;
}

type Hold = "subscribe-answer" | "cursor-read" | "late-subscribe-answer";

/** why: a connect with a cursor at `evt_1` whose pushes arrive while the catch-up has not started: before the subscribe answer, before the cursor answer, or after the subscribe's 10 s deadline. */
async function connectWithHeldPushes(options: {
  readonly hold: Hold;
  readonly logger?: RecordingLogger;
  readonly log: readonly EventEnvelope[];
  readonly pushes: readonly EventEnvelope[];
  /** why: pushes sent between the first and second republish batch, once evt_2 is on the bus. */
  readonly betweenBatches?: readonly EventEnvelope[];
  /** why: the catch-up ends with the overflow warning, which the test waits for. */
  readonly overflows?: boolean;
}) {
  const inner = memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } });
  let openCursor!: () => void;
  const cursorGate = new Promise<void>((resolve) => {
    openCursor = resolve;
  });
  const harness = fleet({
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    relayCursors: {
      read: async (workerId) => {
        if (options.hold === "cursor-read") await cursorGate;
        return inner.read(workerId);
      },
      record: (workerId, cursor) => inner.record(workerId, cursor),
    },
  });
  await harness.service.start();
  const worker = new ScriptedWorkerClient();
  worker.replayLog.push(...options.log);
  const answer = options.hold === "cursor-read" ? () => undefined : worker.holdSubscribe();
  await harness.join("wrk_1", worker);
  await vi.waitFor(() => expect(worker.subscribed).toBe(true));
  if (options.hold === "late-subscribe-answer") {
    harness.clock.advance(WORKER_CALL_TIMEOUT_MS);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    expect(worker.replayRequests).toEqual([]);
  }
  for (const push of options.pushes) worker.pushEvent(push);
  const between = options.betweenBatches;
  if (between !== undefined)
    harness.eventBus.subscribeAll((event) => {
      if (event.id === "evt_2")
        setImmediate(() => {
          for (const push of between) worker.pushEvent(push);
        });
    });
  answer();
  openCursor();
  const last = (between ?? options.pushes).at(-1)?.id;
  const ids = () =>
    harness.events.filter((event) => event.event === "queue.changed").map((event) => event.id);
  await vi.waitFor(() => expect(ids()).toContain(last));
  if (options.overflows === true)
    await vi.waitFor(() => expect(options.logger?.warnings).not.toEqual([]));
  await harness.service.stop();
  return { ids: ids(), worker };
}

// why: an ordering the surface cannot force: the owner-routed facts and the lease index are read off the bus the link republishes onto, and the 10 s bound is `WORKER_CALL_TIMEOUT_MS`.
describe("GatewayService catch-up of a worker's missed events", () => {
  it("on connect, a gateway that holds a cursor pages the worker's events back to it and republishes every newer event oldest first, as a live relay would", async () => {
    const firstPage = await connectWithCursor(numbered(1, 5), 3);
    expect(firstPage.map((event) => event.id)).toEqual(["evt_4", "evt_5"]);
    expect(firstPage.map((event) => event.timestamp)).toEqual([40, 50]);
    expect(firstPage[0]).toMatchObject({
      module: "wait-queue",
      payload: { depth: 4, workerId: "wrk_1" },
    });

    const twoPagesBack = await connectWithCursor(numbered(1, 1_101), 1);
    expect(twoPagesBack.map((event) => event.id)).toEqual(
      numbered(2, 1_101).map((event) => event.id),
    );

    const cursorGone = await connectWithCursor(numbered(1, 4), { id: "evt_gone", timestamp: 25 });
    expect(cursorGone.map((event) => event.id)).toEqual(["evt_3", "evt_4"]);

    const cursorNewerThanAll = await connectWithCursor(numbered(1, 4), {
      id: "evt_gone",
      timestamp: 99,
    });
    expect(cursorNewerThanAll).toEqual([]);

    const cursorAtAnEventTime = await connectWithCursor(numbered(1, 4), {
      id: "evt_gone",
      timestamp: 30,
    });
    expect(cursorAtAnEventTime.map((event) => event.id)).toEqual(["evt_3", "evt_4"]);

    const nothingNew = await connectWithCursor(numbered(1, 4), 4);
    expect(nothingNew).toEqual([]);

    const refused = await connectWithCursor(
      [
        workerEvent(1),
        workerEvent(2, "request.granted"),
        {
          ...workerEvent(3),
          payload: { nested: JSON.parse("[".repeat(64) + "]".repeat(64)) as unknown },
        } as unknown as EventEnvelope,
        workerEvent(4),
      ],
      0,
    );
    expect(refused.map((event) => event.id)).toEqual(["evt_1", "evt_4"]);
  });

  it("live pushes from the moment events.subscribe is sent until the catch-up ends are republished after it, in arrival order, without the ids it already republished", async () => {
    const harness = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 4));
    const answer = worker.holdSubscribe();

    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.subscribed).toBe(true));
    worker.pushEvent(workerEvent(5));
    answer();
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));

    expect(
      harness.events.filter((event) => event.event === "queue.changed").map((event) => event.id),
    ).toEqual(["evt_2", "evt_3", "evt_4", "evt_5"]);
    expect(worker.replayRequests).toEqual([{ limit: 500 }]);

    await harness.service.stop();

    for (const hold of ["cursor-read", "late-subscribe-answer"] as const) {
      const held = await connectWithHeldPushes({
        hold,
        log: numbered(1, 4),
        pushes: [workerEvent(5)],
      });
      expect(held.ids).toEqual(["evt_2", "evt_3", "evt_4", "evt_5"]);
      expect(held.worker.replayRequests).toEqual([{ limit: 500 }]);
    }

    const alsoCaughtUp = await connectWithHeldPushes({
      hold: "subscribe-answer",
      log: numbered(1, 4),
      pushes: [workerEvent(3), workerEvent(5)],
    });
    expect(alsoCaughtUp.ids).toEqual(["evt_2", "evt_3", "evt_4", "evt_5"]);

    const limit = 20_000;
    const atLimitLogger = new RecordingLogger();
    const atLimit = await connectWithHeldPushes({
      hold: "subscribe-answer",
      log: numbered(1, 4),
      logger: atLimitLogger,
      pushes: numbered(1_000, 1_000 + limit - 1),
    });
    expect(atLimit.ids).toEqual([
      "evt_2",
      "evt_3",
      "evt_4",
      ...numbered(1_000, 1_000 + limit - 1).map((push) => push.id),
    ]);
    expect(atLimitLogger.warnings).toEqual([]);

    const flood = numbered(1_000, 1_000 + limit);
    const logger = new RecordingLogger();
    const overflowed = await connectWithHeldPushes({
      hold: "subscribe-answer",
      log: numbered(1, 4),
      logger,
      overflows: true,
      pushes: flood,
    });
    expect(overflowed.ids).toEqual(flood.map((push) => push.id));
    expect(logger.warnings).toEqual([
      {
        fields: {
          caughtUp: 0,
          message: `a worker pushed more than ${limit} events before the catch-up ended`,
          reason: "failed",
          workerId: "wrk_1",
        },
        message:
          "Could not catch up every event a worker emitted while away; earlier ones are lost",
      },
    ]);

    const heldOverlap = [...numbered(2, 201), ...numbered(5_000, 5_000 + limit - 201)];
    expect(heldOverlap).toHaveLength(limit);
    const midLogger = new RecordingLogger();
    const mid = await connectWithHeldPushes({
      betweenBatches: [workerEvent(30_000)],
      hold: "subscribe-answer",
      log: numbered(1, 1_101),
      logger: midLogger,
      overflows: true,
      pushes: heldOverlap,
    });
    expect(mid.ids).toEqual([
      ...numbered(2, 101).map((event) => event.id),
      ...heldOverlap.slice(100).map((push) => push.id),
      "evt_30000",
    ]);
    expect(midLogger.warnings).toMatchObject([{ fields: { caughtUp: 100 } }]);
  });

  it("a push that arrives while the catch-up pages follows every caught-up event, and a refused subscribe relays the held push with no catch-up", async () => {
    const harness = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_101));
    const page = worker.replayEvents.bind(worker);
    worker.replayEvents = async (input) => {
      const answer = await page(input);
      if (worker.replayRequests.length === 1) worker.pushEvent(workerEvent(2_000));
      return answer;
    };
    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    const ids = harness.events.filter((event) => event.event === "queue.changed");
    expect(ids).toHaveLength(1_101);
    expect(ids.at(-1)?.id).toBe("evt_2000");
    await harness.service.stop();

    const refused = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await refused.service.start();
    const other = new ScriptedWorkerClient();
    other.replayLog.push(...numbered(1, 4));
    other.subscribeEvents = async (listener) => {
      other.calls.push("events.subscribe");
      listener({ event: workerEvent(9) });
      throw new SimlockError("HISTORY_UNAVAILABLE", "domain", "refused", {});
    };
    await refused.join("wrk_1", other);
    await vi.waitFor(() => expect(other.calls).toContain("list.get:devices"));
    expect(
      refused.events.filter((event) => event.event === "queue.changed").map((event) => event.id),
    ).toEqual(["evt_9"]);
    expect(other.replayRequests).toEqual([]);
    await refused.service.stop();
  });

  it("a worker with no cursor is relayed live only: no events.replay call, pushes held before the cursor answer go out in arrival order", async () => {
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const harness = fleet({
      relayCursors: {
        read: async () => {
          await gate;
          return undefined;
        },
        record: () => undefined,
      },
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 3));
    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.subscribed).toBe(true));
    worker.pushEvent(workerEvent(5));
    worker.pushEvent(workerEvent(4));
    expect(harness.events.filter((event) => event.event === "queue.changed")).toEqual([]);
    answer();
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    worker.pushEvent(workerEvent(6));
    expect(
      harness.events.filter((event) => event.event === "queue.changed").map((event) => event.id),
    ).toEqual(["evt_5", "evt_4", "evt_6"]);
    expect(worker.calls).not.toContain("events.replay");
    await harness.service.stop();
  });

  it("a catch-up whose page never answers ends at the 10 s bound with what it has, and a completed catch-up of n events logs one info with the count, none for n = 0", async () => {
    const logger = new RecordingLogger();
    const harness = fleet({
      logger,
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_000));
    worker.hangReplayAt = 2;
    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.replayRequests).toHaveLength(2));
    harness.clock.advance(WORKER_CALL_TIMEOUT_MS);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    expect(harness.events.filter((event) => event.event === "queue.changed")).toHaveLength(500);
    expect(logger.warnings).toContainEqual(
      expect.objectContaining({ fields: expect.objectContaining({ reason: "failed" }) }),
    );
    expect(logger.infos).toEqual([]);
    await harness.service.stop();

    const done = new RecordingLogger();
    const complete = fleet({
      logger: done,
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await complete.service.start();
    const other = new ScriptedWorkerClient();
    other.replayLog.push(...numbered(1, 4));
    await complete.join("wrk_1", other);
    await vi.waitFor(() => expect(other.calls).toContain("list.get:devices"));
    expect(done.infos).toEqual([
      {
        fields: { count: 3, workerId: "wrk_1" },
        message: "Caught up events a worker emitted while away",
      },
    ]);
    await complete.service.stop();

    const quiet = new RecordingLogger();
    const caughtUpAlready = fleet({
      logger: quiet,
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_4", timestamp: 40 } }),
    });
    await caughtUpAlready.service.start();
    const newest = new ScriptedWorkerClient();
    newest.replayLog.push(...numbered(1, 4));
    await caughtUpAlready.join("wrk_1", newest);
    await vi.waitFor(() => expect(newest.calls).toContain("list.get:devices"));
    expect(newest.replayRequests).toHaveLength(1);
    expect(quiet.infos).toEqual([]);
    expect(quiet.warnings).toEqual([]);
    await caughtUpAlready.service.stop();
  });

  it("the catch-up runs between events.subscribe and the first refresh, and caught-up lease events trigger no refresh of their own", async () => {
    const connect = async (log: readonly EventEnvelope[]) => {
      const harness = fleet({
        relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
      });
      await harness.service.start();
      const worker = new ScriptedWorkerClient();
      worker.replayLog.push(...log);
      await harness.join("wrk_1", worker);
      await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
      await harness.service.stop();
      return worker.calls;
    };
    const plain = await connect(numbered(1, 4));
    expect(plain.indexOf("events.subscribe")).toBeLessThan(plain.indexOf("events.replay"));
    expect(plain.indexOf("events.replay")).toBeLessThan(plain.indexOf("list.get:devices"));

    const withReleases = await connect([
      workerEvent(1),
      workerEvent(2, "lease.released"),
      workerEvent(3, "lease.released"),
      workerEvent(4, "lease.released"),
    ]);
    expect(withReleases.filter((call) => call === "status.get")).toHaveLength(
      plain.filter((call) => call === "status.get").length,
    );

    const ticking = fleet({
      refreshIntervalMs: 3_000,
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await ticking.service.start();
    const hung = new ScriptedWorkerClient();
    hung.replayLog.push(...numbered(1, 1_000));
    hung.hangReplayAt = 2;
    await ticking.join("wrk_1", hung);
    await vi.waitFor(() => expect(hung.replayRequests).toHaveLength(2));
    const healthy = new ScriptedWorkerClient();
    await ticking.join("wrk_2", healthy);
    await vi.waitFor(() => expect(healthy.calls).toContain("list.get:devices"));
    const statusReads = (client: ScriptedWorkerClient) =>
      client.calls.filter((call) => call === "status.get").length;
    const before = statusReads(hung);
    const healthyBefore = statusReads(healthy);
    ticking.clock.advance(3_000);
    await vi.waitFor(() => expect(statusReads(healthy)).toBeGreaterThan(healthyBefore));
    const afterFirstTick = statusReads(healthy);
    await advanceUntil(ticking.clock, () => statusReads(healthy) > afterFirstTick, {
      stepMs: 3_000,
      withinMs: 3_000 * 4,
    });
    expect(statusReads(hung)).toBeGreaterThan(before);
    ticking.clock.advance(WORKER_CALL_TIMEOUT_MS);
    await vi.waitFor(() => expect(hung.calls).toContain("list.get:devices"));
    await ticking.service.stop();
  });

  it("a refresh asked while the catch-up pages reads the worker and resolves with that view: a saved baseline is listed and an installed runtime is in the catalog", async () => {
    const harness = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_000));
    worker.hangReplayAt = 2;
    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.replayRequests).toHaveLength(2));
    const link = harness.service.target("wrk_1");
    expect(harness.service.workers.view("wrk_1")?.baselines).toBeUndefined();

    worker.baselines = [
      {
        mode: "full",
        model: "iPhone 17",
        name: "warm",
        osVersion: "26.0",
        platform: "ios",
        savedAt: "2026-11-02T13:10:00Z",
        version: 1,
      },
    ];
    worker.catalog = catalogFixture([
      { models: ["iPhone 17"], platform: "ios", runtimes: ["26.0", "27.0"] },
    ]);
    await link?.refresh({ includeCatalog: true });
    expect(harness.service.workers.view("wrk_1")?.baselines?.map((entry) => entry.name)).toEqual([
      "warm",
    ]);
    expect(
      harness.service.workers.view("wrk_1")?.catalog?.find((entry) => entry.platform === "ios")
        ?.runtimes,
    ).toEqual(["26.0", "27.0"]);

    await harness.service.stop();
  });

  describe("the lease index while the catch-up runs", () => {
    /** why: a connect whose catch-up pages (the second page never answers) and then republishes five batches, the newest event being the end of the lease the index holds and the worker no longer lists. */
    async function indexedLeaseCatchUp(lastEvent: EventEnvelope, hangAt: number | undefined) {
      const harness = fleet({
        relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
      });
      const leaseIndex = new FleetLeaseIndex("gw:instance-1:");
      leaseIndex.add({
        gatewayLeaseId: "wrk_1.lse_a",
        grantedAt: 1,
        ownerId: "alice",
        requesterId: "alice",
        workerId: "wrk_1",
        workerLeaseId: "lse_a",
      });
      const facts: OwnerRoutedFact[] = [];
      new GatewayOwnerRoutedFacts(harness.eventBus, leaseIndex).subscribe((fact) =>
        facts.push(fact),
      );
      const upkeep = new FleetIndexUpkeep({
        clock: harness.clock,
        endedLeaseIds: new MemoryEndedLeaseIds({ clock: harness.clock, retentionMs: 86_400_000 }),
        leaseIndex,
        views: harness.service.workers,
      });
      harness.service.workers.onViewsChanged(() => upkeep.reconcile());
      await harness.service.start();
      const worker = new ScriptedWorkerClient();
      worker.status = statusFixture({ leases: [] });
      worker.replayLog.push(...numbered(1, 999), lastEvent);
      if (hangAt !== undefined) worker.hangReplayAt = hangAt;
      await harness.join("wrk_1", worker);
      return { facts, harness, leaseIndex, worker };
    }
    const held = (leaseIndex: FleetLeaseIndex) => leaseIndex.resolve("wrk_1.lse_a") !== undefined;
    /** why: a worker answers each `status.get` with a new leases array, which is what upkeep tells a new snapshot by. */
    const snapshot = (worker: ScriptedWorkerClient, link: WorkerLink | undefined) => {
      worker.status = statusFixture({ leases: [] });
      return link?.refresh();
    };

    it("two snapshots while it runs, one while it pages and one between republish batches, keep an ended lease's entry until its caught-up end arrives, and its owner gets lease-lost", async () => {
      const ended = {
        ...workerEvent(1_000, "lease.expired"),
        payload: { deviceId: "dev_1", leaseId: "lse_a" },
      } as unknown as EventEnvelope;
      const { facts, harness, leaseIndex, worker } = await indexedLeaseCatchUp(ended, 2);
      await vi.waitFor(() => expect(worker.replayRequests).toHaveLength(2));
      const link = harness.service.target("wrk_1");

      await snapshot(worker, link);
      expect(held(leaseIndex)).toBe(true);

      const betweenBatches: { held: boolean; endRelayed: boolean }[] = [];
      harness.eventBus.subscribeAll((event) => {
        if (event.id === "evt_501")
          setImmediate(() => {
            void snapshot(worker, link)?.then(() =>
              betweenBatches.push({
                endRelayed: harness.events.some((other) => other.id === "evt_1000"),
                held: held(leaseIndex),
              }),
            );
          });
      });
      harness.clock.advance(WORKER_CALL_TIMEOUT_MS);
      await vi.waitFor(() => expect(betweenBatches).toHaveLength(1));
      expect(betweenBatches).toEqual([{ endRelayed: false, held: true }]);

      await vi.waitFor(() =>
        expect(facts).toMatchObject([{ leaseId: "wrk_1.lse_a", type: "lease-lost" }]),
      );
      expect(held(leaseIndex)).toBe(false);
      await harness.service.stop();
    });

    it("after a catch-up that failed, two later snapshots without the lease still remove its entry", async () => {
      const { harness, leaseIndex, worker } = await indexedLeaseCatchUp(workerEvent(1_000), 2);
      await vi.waitFor(() => expect(worker.replayRequests).toHaveLength(2));
      const link = harness.service.target("wrk_1");
      await snapshot(worker, link);
      await snapshot(worker, link);
      expect(held(leaseIndex)).toBe(true);

      harness.clock.advance(WORKER_CALL_TIMEOUT_MS);
      await vi.waitFor(() => expect(harness.service.workers.isCatchingUp("wrk_1")).toBe(false));
      await snapshot(worker, link);
      await snapshot(worker, link);
      expect(held(leaseIndex)).toBe(false);
      await harness.service.stop();
    });
  });

  it("owner-routed pushes follow a caught-up lease end or crash notice for a lease the index holds, and none for a local lease or an index without it", async () => {
    const connect = async (options: {
      readonly indexed: boolean;
      readonly log: readonly EventEnvelope[];
    }) => {
      const harness = fleet({
        relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
      });
      const index = new FleetLeaseIndex("gw:instance-1:");
      if (options.indexed)
        index.add({
          gatewayLeaseId: "wrk_1.lse_a",
          grantedAt: 1,
          ownerId: "alice",
          requesterId: "alice",
          workerId: "wrk_1",
          workerLeaseId: "lse_a",
        });
      const facts: OwnerRoutedFact[] = [];
      new GatewayOwnerRoutedFacts(harness.eventBus, index).subscribe((fact) => facts.push(fact));
      await harness.service.start();
      const worker = new ScriptedWorkerClient();
      worker.replayLog.push(workerEvent(1), ...options.log);
      await harness.join("wrk_1", worker);
      await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
      await harness.service.stop();
      return { facts, index, relayed: harness.events.map((event) => event.event) };
    };
    const lease = (n: number, event: string, extra: Record<string, unknown> = {}) =>
      ({
        ...workerEvent(n, event),
        payload: { deviceId: "dev_1", leaseId: "lse_a", ...extra },
      }) as unknown as EventEnvelope;

    const expired = await connect({ indexed: true, log: [lease(2, "lease.expired")] });
    expect(expired.facts).toMatchObject([
      { leaseId: "wrk_1.lse_a", ownerId: "alice", reason: "expired", type: "lease-lost" },
    ]);
    expect(expired.index.resolve("wrk_1.lse_a")).toBeUndefined();

    const lost = await connect({
      indexed: true,
      log: [lease(2, "lease.released", { reason: "device-lost" })],
    });
    expect(lost.facts).toMatchObject([{ reason: "device-lost", type: "lease-lost" }]);

    const standing = await connect({
      indexed: true,
      log: [lease(2, "device.crash-detected"), lease(3, "device.recovered", { attempts: 2 })],
    });
    expect(standing.facts).toMatchObject([
      { type: "device-unhealthy" },
      { attempts: 2, type: "device-recovered" },
    ]);
    expect(standing.index.resolve("wrk_1.lse_a")).toBeDefined();

    const unknown = await connect({ indexed: false, log: [lease(2, "lease.expired")] });
    expect(unknown.facts).toEqual([]);
    expect(unknown.relayed).toContain("lease.expired");

    const local = await connect({
      indexed: true,
      log: [lease(2, "lease.expired", { leaseId: "lse_local" })],
    });
    expect(local.facts).toEqual([]);
  });

  it("a catch-up that cannot finish ends with what it has, republishes it, and the daemon log says a gap is left", async () => {
    const logger = new RecordingLogger();
    const harness = fleet({
      logger,
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_000));
    worker.failReplayAt = {
      call: 2,
      error: new SimlockError("HISTORY_UNAVAILABLE", "domain", "The history is not available", {}),
    };

    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));

    const relayed = harness.events.filter((event) => event.event === "queue.changed");
    expect(relayed.map((event) => event.id)).toEqual(numbered(501, 1_000).map((event) => event.id));
    expect(logger.warnings).toContainEqual({
      fields: {
        caughtUp: 500,
        message: "The history is not available",
        reason: "failed",
        workerId: "wrk_1",
      },
      message: "Could not catch up every event a worker emitted while away; earlier ones are lost",
    });

    await harness.service.stop();
  });

  it("each event the link republishes, live or caught up, records that worker's cursor, and an event the relay refuses leaves it", async () => {
    const cursors = memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } });
    const harness = fleet({ relayCursors: cursors });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_101));
    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_1101", timestamp: 11_010 });

    worker.pushEvent(workerEvent(1_102));
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_1102", timestamp: 11_020 });

    worker.pushEvent(workerEvent(1_103, "request.granted"));
    expect(await cursors.read("wrk_1")).toEqual({ id: "evt_1102", timestamp: 11_020 });

    await harness.service.stop();
  });

  it("a catch-up that reaches the page cap or the start of the worker's history republishes what it has and logs the reason", async () => {
    for (const { events, caughtUp, reason } of [
      { events: 25_000, caughtUp: 20_000, reason: "page-cap" },
      { events: 800, caughtUp: 800, reason: "history-start" },
    ]) {
      const logger = new RecordingLogger();
      const harness = fleet({
        logger,
        relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_gone", timestamp: 0 } }),
      });
      await harness.service.start();
      const worker = new ScriptedWorkerClient();
      worker.replayLog.push(...numbered(1, events));

      await harness.join("wrk_1", worker);
      await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));

      const relayed = harness.events.filter((event) => event.event === "queue.changed");
      expect(relayed).toHaveLength(caughtUp);
      expect(relayed[0]?.id).toBe(`evt_${events - caughtUp + 1}`);
      expect(worker.replayRequests).toHaveLength(Math.ceil(caughtUp / 500));
      expect(logger.warnings).toContainEqual({
        fields: { caughtUp, reason, workerId: "wrk_1" },
        message:
          "Could not catch up every event a worker emitted while away; earlier ones are lost",
      });

      await harness.service.stop();
    }
  });

  it("a catch-up republishes in batches that let the event loop run, and stops at a batch boundary once its link is closed, and a push held then is not republished", async () => {
    const harness = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_1", timestamp: 10 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...numbered(1, 1_100));
    let looped = false;
    let loopedBeforeLast = false;
    let stopped: Promise<void> | undefined;
    harness.eventBus.subscribeAll((event) => {
      if (event.id === "evt_2") setImmediate(() => (looped = true));
      if (event.id === "evt_1100") loopedBeforeLast = looped;
    });

    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));
    expect(loopedBeforeLast).toBe(true);

    const cursors = memoryRelayCursors({ wrk_2: { id: "evt_1", timestamp: 10 } });
    const second = fleet({ relayCursors: cursors });
    await second.service.start();
    const other = new ScriptedWorkerClient();
    other.replayLog.push(...numbered(1, 1_100));
    second.eventBus.subscribeAll((event) => {
      if (event.id === "evt_101") stopped = second.service.stop();
    });
    await second.join("wrk_2", other);
    await vi.waitFor(() => expect(stopped).toBeDefined());
    await stopped;
    await new Promise((resolve) => setImmediate(resolve));
    expect(second.events.filter((event) => event.event === "queue.changed")).toHaveLength(100);
    expect(await cursors.read("wrk_2")).toEqual({ id: "evt_101", timestamp: 1_010 });

    await harness.service.stop();

    const third = fleet({
      relayCursors: memoryRelayCursors({ wrk_3: { id: "evt_1", timestamp: 10 } }),
    });
    await third.service.start();
    const slow = new ScriptedWorkerClient();
    slow.replayLog.push(...numbered(1, 3));
    const answer = slow.holdSubscribe();
    await third.join("wrk_3", slow);
    await vi.waitFor(() => expect(slow.subscribed).toBe(true));
    slow.pushEvent(workerEvent(9));
    const closing = third.service.stop();
    answer();
    await closing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(third.events.filter((event) => event.event === "queue.changed")).toEqual([]);

    const logger = new RecordingLogger();
    const fourth = fleet({
      logger,
      relayCursors: memoryRelayCursors({ wrk_4: { id: "evt_1", timestamp: 10 } }),
    });
    await fourth.service.start();
    const pending = new ScriptedWorkerClient();
    pending.replayLog.push(...numbered(1, 3));
    pending.hangReplayAt = 1;
    await fourth.join("wrk_4", pending);
    await vi.waitFor(() => expect(pending.replayRequests).toHaveLength(1));
    const closingFourth = fourth.service.stop();
    fourth.clock.advance(WORKER_CALL_TIMEOUT_MS);
    await closingFourth;
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.warnings).toEqual([]);
  });
});
