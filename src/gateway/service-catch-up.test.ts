import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "../bus/index.js";
import { SimlockError } from "../admin/index.js";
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
});
