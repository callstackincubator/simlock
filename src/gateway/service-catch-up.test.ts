import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "../bus/index.js";
import { SimlockError } from "../admin/index.js";
import { memoryRelayCursors } from "./index.js";
import { fleet, RecordingLogger } from "./test-service.js";
import { ScriptedWorkerClient } from "./test-support.js";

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

  it("a catch-up republishes in batches that let the event loop run, and stops at a batch boundary once its link is closed", async () => {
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
  });
});
