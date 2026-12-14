import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "../bus/index.js";
import { memoryRelayCursors } from "./index.js";
import { fleet } from "./test-service.js";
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

describe("GatewayService catch-up of a worker's missed events", () => {
  it("on connect, a gateway that holds a cursor pages the worker's events back to it and republishes every newer event oldest first, as a live relay would", async () => {
    const harness = fleet({
      relayCursors: memoryRelayCursors({ wrk_1: { id: "evt_3", timestamp: 30 } }),
    });
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    worker.replayLog.push(...[1, 2, 3, 4, 5].map((n) => workerEvent(n)));

    await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(worker.calls).toContain("list.get:devices"));

    const relayed = harness.events.filter((event) => event.event === "queue.changed");
    expect(relayed.map((event) => event.id)).toEqual(["evt_4", "evt_5"]);
    expect(relayed.map((event) => event.timestamp)).toEqual([40, 50]);
    expect(relayed[0]).toMatchObject({
      module: "wait-queue",
      payload: { depth: 4, workerId: "wrk_1" },
    });

    await harness.service.stop();
  });
});
