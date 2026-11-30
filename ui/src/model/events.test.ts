import { describe, expect, it } from "vitest";

import {
  type ConsoleEvent,
  eventsOfWorker,
  eventWorkerId,
  MAX_EVENTS,
  mergeEvents,
  payloadPairs,
  readEvent,
  readOlder,
  readReplay,
  sinceFor,
  subjectOf,
  timeOfDay,
  workerIdOf,
} from "./events";

const T0 = Date.parse("2026-10-02T11:30:00Z");

function event(name: string, payload: unknown = {}, seq = 1, id = `evt_${seq}`): ConsoleEvent {
  return { event: name, id, payload, seq, timestamp: T0 };
}

describe("an envelope off the wire", () => {
  it("is not an event without a numeric seq, a timestamp that is a date, or a string name and id", () => {
    const valid = { event: "lease.granted", id: "evt_1", seq: 1, timestamp: T0 };
    const broken = [
      { event: "lease.granted", id: "evt_a", timestamp: T0 },
      { event: "lease.granted", id: "evt_b", seq: 1 },
      { id: "evt_c", seq: 2, timestamp: T0 },
      { event: "lease.granted", id: "evt_d", seq: 3, timestamp: 1e300 },
      { event: "lease.granted", id: "evt_e", seq: 5, timestamp: "2026-10-02T11:30:00Z" },
      { event: "lease.granted", id: "evt_f", seq: "6", timestamp: T0 },
      { event: 7, id: "evt_g", seq: 7, timestamp: T0 },
      { event: "lease.granted", seq: 8, timestamp: T0 },
      { event: "lease.granted", id: 9, seq: 9, timestamp: T0 },
      null,
      "text",
    ];

    expect(readReplay({ events: [...broken, valid] }).map((entry) => entry.id)).toEqual(["evt_1"]);
    expect(broken.map(readEvent)).toEqual(broken.map(() => undefined));
  });

  it("is refused as unreadable when the answer has no events list", () => {
    expect(() => readReplay({ items: [] })).toThrow(SyntaxError);
    expect(() => readReplay(null)).toThrow(SyntaxError);
  });
});

describe("the events the console holds", () => {
  it("show an event seen twice once, and two ids with the same seq and time both", () => {
    const first = event("lease.granted", {}, 1, "evt_a");
    const merged = mergeEvents([first], [first, event("lease.granted", {}, 1, "evt_b")]);

    expect(merged.map((entry) => entry.id).sort()).toEqual(["evt_a", "evt_b"]);
  });
});

describe("the events an older page adds", () => {
  const at = (seq: number): ConsoleEvent => ({
    ...event("lease.renewed", {}, seq),
    timestamp: T0 + seq,
  });

  it("go below the newer ones in order, show once an event the stream also brought, and give way to the newer ones past the cap", () => {
    const held = [at(9), at(8), at(7)];
    const page = [at(4), at(5), at(6), at(7)];

    const merged = mergeEvents(held, page);

    expect(merged.map((entry) => entry.seq)).toEqual([9, 8, 7, 6, 5, 4]);
    const full = Array.from({ length: MAX_EVENTS }, (_, index) => at(1_000 + MAX_EVENTS - index));
    const capped = mergeEvents(full.slice(0, MAX_EVENTS - 2), [at(3), at(2), at(1)]);
    expect(capped).toHaveLength(MAX_EVENTS);
    expect(capped.at(-1)?.seq).toBe(2);
  });
});

describe("a page of older events", () => {
  it("is full when the reply held 100 events, even if some were malformed, and not full with 99", () => {
    const body = (count: number) => ({
      events: Array.from({ length: count }, (_, index) =>
        index === 0 ? { malformed: true } : event("lease.renewed", {}, index),
      ),
    });

    expect(readOlder(body(100)).full).toBe(true);
    expect(readOlder(body(100)).events).toHaveLength(99);
    expect(readOlder(body(99)).full).toBe(false);
  });
});

describe("the gap to load after the stream was closed", () => {
  it("is rounded up to whole seconds, so its first event is inside the window", () => {
    expect(sinceFor(1_300)).toBe("2s");
    expect(sinceFor(2_000)).toBe("2s");
  });
});

describe("an event's subject", () => {
  it("is the word before the first dot, or other for a word the console does not know", () => {
    expect(
      ["lease.granted", "device.ready", "worker.connected", "component.installed"].map(subjectOf),
    ).toEqual(["lease", "device", "worker", "component"]);
    expect(["daemon.started", "gizmo.frobnicated", "plain"].map(subjectOf)).toEqual([
      "other",
      "other",
      "other",
    ]);
  });
});

describe("an event's worker", () => {
  it("is the workerId its payload names", () => {
    expect(workerIdOf(event("lease.granted", { workerId: "wrk_1" }))).toBe("wrk_1");
    expect(workerIdOf(event("lease.granted", {}))).toBeUndefined();
    expect(workerIdOf(event("lease.granted", "text"))).toBeUndefined();
  });

  it("also reads the worker a gateway's lease.rejected names, and no other event's", () => {
    const worker = { worker: "wrk_1" };
    expect(eventWorkerId(event("lease.rejected", worker))).toBe("wrk_1");
    expect(eventWorkerId(event("request.granted", worker))).toBeUndefined();
    expect(eventWorkerId(event("lease.declined", worker))).toBeUndefined();
    expect(eventWorkerId(event("lease.granted", { workerId: "wrk_2" }))).toBe("wrk_2");
    expect(workerIdOf(event("lease.rejected", worker))).toBeUndefined();
  });

  it("is none for worker.rejected, whose workerId is what a refused dial claimed", () => {
    expect(workerIdOf(event("worker.rejected", { workerId: "wrk_1" }))).toBeUndefined();
  });
});

describe("an event's payload", () => {
  it("is every key as the daemon spelled it, text as itself and anything else as JSON", () => {
    expect(
      payloadPairs({ count: 3, nested: { deep: true }, reason: "because", workerId: "wrk_1" }),
    ).toEqual([
      { key: "count", value: "3" },
      { key: "nested", value: '{"deep":true}' },
      { key: "reason", value: "because" },
      { key: "workerId", value: "wrk_1" },
    ]);
  });

  it("shows as one pair, payload, when it is not an object, and as none when absent", () => {
    expect(payloadPairs(["a", 1])).toEqual([{ key: "payload", value: '["a",1]' }]);
    expect(payloadPairs("text")).toEqual([{ key: "payload", value: "text" }]);
    expect(payloadPairs(null)).toEqual([{ key: "payload", value: "null" }]);
    expect(payloadPairs(undefined)).toEqual([]);
    expect(payloadPairs({})).toEqual([]);
  });
});

describe("an event's time", () => {
  it("is its time of day on the browser's clock face", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      expect(timeOfDay(T0)).toBe("17:00:00");
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("the events of one worker", () => {
  const events = [
    event("lease.granted", { workerId: "wrk_1" }, 1),
    event("worker.drained", { workerId: "wrk_2" }, 3),
    event("lease.granted", { leaseId: "lse_1" }, 2),
    event("worker.rejected", { workerId: "wrk_1" }, 4),
    event("lease.rejected", { worker: "wrk_2" }, 5),
  ];
  const ids = (list: readonly ConsoleEvent[]) => list.map((entry) => entry.id);

  it("are those whose payload names the worker, newest first, on a gateway and until the mode is known, and every event on a single host", () => {
    expect(ids(eventsOfWorker(events, "wrk_1", "gateway"))).toEqual(["evt_1"]);
    expect(ids(eventsOfWorker(events, "wrk_1", undefined))).toEqual(["evt_1"]);
    expect(ids(eventsOfWorker(events, "wrk_2", "gateway"))).toEqual(["evt_5", "evt_3"]);
    expect(ids(eventsOfWorker(events, "wrk_1", "worker"))).toEqual([
      "evt_5",
      "evt_4",
      "evt_3",
      "evt_2",
      "evt_1",
    ]);
  });
});
