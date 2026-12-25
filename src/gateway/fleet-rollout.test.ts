import { describe, expect, it, onTestFinished } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { promiseState } from "../test-support/promise-state.js";
import type { FleetRolloutRecord } from "./fleet-rollout.js";
import { NoopLogger } from "../ports/logging/index.js";
import { startFleetRolloutTicks } from "./fleet-rollout.js";
import { buildFleet, connectWorker, REQUEST, requestOptions, tick } from "./test-fleet.js";
import { addWorker, GATEWAY_VERSION, memoryFile, rolloutOver } from "./test-fleet-rollout.js";
import { grantFixture, ScriptedWorkerClient } from "./test-support.js";

// why: the rollout is a part of the decomposed gateway module, driven over `buildFleet`'s registry and directory as the fleet coordinator's tests are.
describe("the fleet rollout's canary", () => {
  it("holds the behind worker with the fewest leases and sends it the gateway's version, touching no other", async () => {
    const fleet = buildFleet();
    const idle = addWorker(fleet, "wrk_a", "0.11.0");
    const leased = addWorker(fleet, "wrk_b", "0.11.0", 1);

    await rolloutOver(fleet).tick();

    expect(idle.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(fleet.workers.view("wrk_a")?.held).toBe(true);
    expect(leased.updateInputs).toEqual([]);
    expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
  });
});

describe("the fleet rollout's soak", () => {
  it("holds the next worker only once the canary has stayed on the gateway's version for 10 minutes", async () => {
    const fleet = buildFleet();
    const canary = addWorker(fleet, "wrk_a", "0.11.0");
    const next = addWorker(fleet, "wrk_b", "0.11.0");
    const rollout = rolloutOver(fleet);
    await rollout.tick();
    expect(canary.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);

    fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
    await rollout.tick();
    fleet.clock.advance(10 * 60_000 - 1);
    await rollout.tick();

    expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
    expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
    expect(next.updateInputs).toEqual([]);

    fleet.clock.advance(1);
    await rollout.tick();

    expect(fleet.workers.view("wrk_b")?.held).toBe(true);
    expect(next.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(canary.updateInputs).toHaveLength(1);
  });
});

describe("the fleet rollout's canary health", () => {
  it.each(["starting", "failed"] as const)(
    "does not count a canary on the gateway's version whose daemon health is %s as back, so the next worker waits",
    async (health) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const next = addWorker(fleet, "wrk_b", "0.11.0");
      const rollout = rolloutOver(fleet);
      await rollout.tick();

      fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION, health });
      await rollout.tick();
      fleet.clock.advance(10 * 60_000);
      await rollout.tick();

      expect(next.updateInputs).toEqual([]);
      expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);

      fleet.workers.refresh("wrk_a", { health: "running" });
      await rollout.tick();
      fleet.clock.advance(10 * 60_000);
      await rollout.tick();

      expect(next.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    },
  );
});

describe("the fleet rollout's canary after a restart", () => {
  it("does not read the old session's health as back: a canary that reconnected and reports starting is no halt, and counts as back once it runs", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const next = addWorker(fleet, "wrk_b", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    fleet.workers.disconnected("wrk_a");
    fleet.workers.connected("wrk_a", undefined, GATEWAY_VERSION);
    await rollout.tick();

    fleet.workers.refresh("wrk_a", { health: "starting" });
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();

    expect(file.record.halted).toBeUndefined();
    expect(next.updateInputs).toEqual([]);

    fleet.workers.refresh("wrk_a", { health: "running" });
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();

    expect(next.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });
});

describe("the fleet rollout just after a restart", () => {
  it.each([
    { name: "the canary first", order: ["wrk_a", "wrk_b", "wrk_c"] },
    { name: "the canary last", order: ["wrk_c", "wrk_b", "wrk_a"] },
  ])(
    "holds, sends, announces and updates itself not at all for 10 minutes while workers reconnect, then goes on past the canary and announces the end once: $name",
    async ({ order }) => {
      const fleet = buildFleet();
      const finished: unknown[] = [];
      fleet.eventBus.subscribe("fleet.update-finished", (event) => finished.push(event.payload));
      const own: string[] = [];
      const rollout = rolloutOver(
        fleet,
        1,
        memoryFile({ lastUpdate: { to: GATEWAY_VERSION } }),
        undefined,
        {
          startedAt: fleet.clock.now(),
          step: () => ({ ok: true, to: "0.13.0" }),
          update: {
            ready: () => true,
            requireInstall: async () => {},
            start: async (to) => own.push(to),
          },
        },
      );
      const workers = {
        wrk_a: { version: GATEWAY_VERSION, leases: 0 },
        wrk_b: { version: "0.11.0", leases: 1 },
        wrk_c: { version: "0.11.0", leases: 2 },
      };
      const clients = new Map<string, ScriptedWorkerClient>();
      const held = () => order.filter((id) => fleet.workers.view(id)?.held === true);
      const sends = () => [...clients.values()].flatMap((client) => client.updateInputs);
      const reconnect = async (id: keyof typeof workers) => {
        clients.set(id, addWorker(fleet, id, workers[id].version, workers[id].leases));
        await rollout.tick();
      };
      const [first, second, last] = order as [
        keyof typeof workers,
        keyof typeof workers,
        keyof typeof workers,
      ];
      await reconnect(first);
      await reconnect(second);
      fleet.clock.advance(10 * 60_000 - 1);
      await rollout.tick();
      await reconnect(last);

      expect({ held: held(), sends: sends(), finished, own }).toEqual({
        held: [],
        sends: [],
        finished: [],
        own: [],
      });

      fleet.clock.advance(1);
      await rollout.tick();

      expect(held()).toEqual(["wrk_b"]);
      expect(sends()).toEqual([]);

      fleet.workers.refresh("wrk_b", { leases: [] });
      await rollout.tick();
      fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION });
      await rollout.tick();

      expect(held()).toEqual(["wrk_c"]);
      expect(clients.get("wrk_c")?.updateInputs).toEqual([]);
      expect(finished).toEqual([]);

      fleet.workers.refresh("wrk_c", { leases: [] });
      await rollout.tick();
      fleet.workers.refresh("wrk_c", { version: GATEWAY_VERSION });
      await rollout.tick();
      await rollout.tick();

      expect(sends()).toHaveLength(2);
      expect(finished).toEqual([{ to: GATEWAY_VERSION, workers: 2 }]);
    },
  );
});

describe("the fleet rollout's canary in the gateway's first 10 minutes", () => {
  it("soaks a worker updated in those minutes for 10 minutes from its return, not from the gateway's start", async () => {
    const fleet = buildFleet();
    const canary = new ScriptedWorkerClient();
    fleet.directory.add("wrk_a", canary);
    const protocol = { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } };
    fleet.workers.incompatible("wrk_a", undefined, protocol, "0.11.0");
    const next = addWorker(fleet, "wrk_b", "0.11.0");
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      startedAt: fleet.clock.now(),
    });
    await rollout.tick();
    expect(canary.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);

    fleet.clock.advance(8 * 60_000);
    addWorker(fleet, "wrk_a", GATEWAY_VERSION);
    await rollout.tick();
    fleet.clock.advance(10 * 60_000 - 1);
    await rollout.tick();
    expect(next.updateInputs).toEqual([]);

    fleet.clock.advance(1);
    await rollout.tick();
    expect(next.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });
});

describe("the fleet rollout's health", () => {
  it.each([
    {
      name: "the canary disconnects 5 minutes after it came back",
      after: 5 * 60_000,
      halts: "worker wrk_a disconnected within 10 minutes of updating to 0.12.0",
    },
    {
      name: "the canary is gone when the tick that ends its 10 minutes runs",
      after: 10 * 60_000,
      halts: "worker wrk_a disconnected within 10 minutes of updating to 0.12.0",
    },
    {
      name: "the canary's daemon health fails 5 minutes after it came back",
      after: 5 * 60_000,
      health: "failed" as const,
      halts: "worker wrk_a was unhealthy within 10 minutes of updating to 0.12.0",
    },
  ])(
    "a canary that leaves or fails after coming back halts worker-unhealthy only within 10 minutes: $name",
    async ({ after, halts, ...rest }) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const next = addWorker(fleet, "wrk_b", "0.11.0", 1);
      const file = memoryFile();
      const rollout = rolloutOver(fleet, 1, file);
      await rollout.tick();
      fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
      await rollout.tick();
      fleet.clock.advance(after);
      if ("health" in rest) fleet.workers.refresh("wrk_a", { health: rest.health });
      else fleet.workers.disconnected("wrk_a");
      await rollout.tick();

      expect(file.record.halted?.message).toBe(halts);
      if (halts === undefined) return;
      expect(file.record.halted).toMatchObject({
        to: GATEWAY_VERSION,
        workerId: "wrk_a",
        reason: "worker-unhealthy",
      });
      expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
      await rollout.tick();
      expect(next.updateInputs).toEqual([]);
    },
  );

  it("halts worker-unhealthy when a sent worker is first seen healthy on the new version after its 30 minutes", async () => {
    const fleet = buildFleet();
    const client = addWorker(fleet, "wrk_a", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    expect(client.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    fleet.clock.advance(31 * 60_000);
    fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });

    await rollout.tick();

    expect(file.record.halted).toMatchObject({
      reason: "worker-unhealthy",
      workerId: "wrk_a",
      message: `worker wrk_a was not back on ${GATEWAY_VERSION} within 30 minutes`,
    });
  });

  it("halts worker-unhealthy once when the canary is not back within 30 minutes, announcing it once", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    addWorker(fleet, "wrk_b", "0.11.0", 1);
    const file = memoryFile();
    const halts: unknown[] = [];
    fleet.eventBus.subscribe("fleet.update-halted", (event) => halts.push(event.payload));
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    fleet.clock.advance(30 * 60_000 - 1);
    await rollout.tick();
    expect(file.record.halted).toBeUndefined();

    fleet.clock.advance(1);
    await rollout.tick();
    await rollout.tick();

    expect(file.record.halted).toMatchObject({
      to: GATEWAY_VERSION,
      workerId: "wrk_a",
      reason: "worker-unhealthy",
      message: "worker wrk_a was not back on 0.12.0 within 30 minutes",
    });
    expect(halts).toEqual([
      {
        to: GATEWAY_VERSION,
        workerId: "wrk_a",
        reason: "worker-unhealthy",
        message: "worker wrk_a was not back on 0.12.0 within 30 minutes",
      },
    ]);
    expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);

    await rollout.resume();
    await rollout.tick();
    await rollout.tick();

    expect(halts).toHaveLength(1);
    expect(file.record.halted).toBeUndefined();
  });
});

// why: the health deadline (30 minutes from the send) and the soak (10 minutes from coming back) are one check of a sent worker, so each state of the worker is crossed with each deadline, a pause or a halt included (ADR 0125 §7).
describe("the fleet rollout's sent worker, by state and deadline", () => {
  type Step = readonly [
    number,
    "back" | "disconnect" | "fail" | "pause" | "resume" | "halt" | "tick",
  ];
  const SOAK_DISCONNECTED = "worker wrk_a disconnected within 10 minutes of updating to 0.12.0";
  it.each<{ name: string; steps: readonly Step[]; halts?: string; nextSent: boolean }>([
    {
      name: "back, seen healthy when the soak ends",
      steps: [
        [2, "back"],
        [12, "tick"],
      ],
      nextSent: true,
    },
    {
      name: "back, gone when the soak ends",
      steps: [
        [2, "back"],
        [12, "disconnect"],
      ],
      halts: SOAK_DISCONNECTED,
      nextSent: false,
    },
    {
      name: "back, unhealthy when the soak ends",
      steps: [
        [2, "back"],
        [12, "fail"],
      ],
      halts: "worker wrk_a was unhealthy within 10 minutes of updating to 0.12.0",
      nextSent: false,
    },
    {
      name: "back, paused through the soak, resumed before the 30 minutes",
      steps: [
        [2, "back"],
        [5, "pause"],
        [15, "resume"],
      ],
      nextSent: true,
    },
    {
      name: "back, paused past the 30 minutes, resumed",
      steps: [
        [2, "back"],
        [5, "pause"],
        [45, "resume"],
      ],
      nextSent: true,
    },
    {
      name: "back only while paused, resumed past the 30 minutes",
      steps: [
        [5, "pause"],
        [20, "back"],
        [45, "resume"],
      ],
      nextSent: true,
    },
    {
      name: "not back while paused, resumed past the 30 minutes",
      steps: [
        [5, "pause"],
        [45, "resume"],
      ],
      halts: "worker wrk_a was not back on 0.12.0 within 30 minutes",
      nextSent: false,
    },
    {
      name: "back, halted for another worker, resumed past the 30 minutes",
      steps: [
        [2, "back"],
        [5, "halt"],
        [45, "resume"],
      ],
      nextSent: true,
    },
    {
      name: "back only while halted, resumed past the 30 minutes",
      steps: [
        [5, "halt"],
        [20, "back"],
        [45, "resume"],
      ],
      nextSent: true,
    },
    {
      name: "back, gone while paused within the soak, resumed",
      steps: [
        [2, "back"],
        [5, "pause"],
        [8, "disconnect"],
        [15, "resume"],
      ],
      halts: SOAK_DISCONNECTED,
      nextSent: false,
    },
    {
      name: "back first seen after the 30 minutes",
      steps: [[31, "back"]],
      halts: "worker wrk_a was not back on 0.12.0 within 30 minutes",
      nextSent: false,
    },
  ])("$name", async ({ steps, halts, nextSent }) => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const next = addWorker(fleet, "wrk_b", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    const act: Record<Step[1], () => Promise<void> | void> = {
      back: () => fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION }),
      disconnect: () => fleet.workers.disconnected("wrk_a"),
      fail: () => fleet.workers.refresh("wrk_a", { health: "failed" }),
      pause: () => rollout.pause(),
      resume: () => rollout.resume(),
      tick: () => undefined,
      halt: () => {
        file.record = {
          ...file.record,
          halted: {
            to: GATEWAY_VERSION,
            workerId: "wrk_c",
            reason: "worker-failed",
            message: "x",
            at: 0,
          },
        };
      },
    };
    let at = 0;
    for (const [minute, action] of steps) {
      fleet.clock.advance((minute - at) * 60_000);
      at = minute;
      await act[action]();
      await rollout.tick();
    }

    expect(file.record.halted?.message).toBe(halts);
    expect(next.updateInputs).toEqual(nextSent ? [{ version: GATEWAY_VERSION }] : []);
  });
});

// why: a sent worker that has not come back is in flight whether or not it is still held, since a pause or a halt releases every hold and a resume does not send it again (I6, B10).
describe("the fleet rollout's in-flight workers after a pause", () => {
  it.each([
    { name: "the canary, which has not come back", maxUnavailable: 1, canaryBack: false },
    {
      name: "maxUnavailable workers, behind a canary that is back",
      maxUnavailable: 2,
      canaryBack: true,
    },
  ])(
    "starts no worker beyond the ones still restarting after pause and resume: $name",
    async ({ maxUnavailable, canaryBack }) => {
      const fleet = buildFleet();
      const ids = ["wrk_a", "wrk_b", "wrk_c", "wrk_d"];
      const clients = ids.map((id) => addWorker(fleet, id, "0.11.0"));
      const rollout = rolloutOver(fleet, maxUnavailable);
      await rollout.tick();
      if (canaryBack) {
        fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
        await rollout.tick();
        fleet.clock.advance(10 * 60_000);
        await rollout.tick();
      }
      const inFlight = ids.filter(
        (_, index) => clients[index]?.updateInputs.length === 1 && !(canaryBack && index === 0),
      );
      expect(inFlight).toHaveLength(maxUnavailable);
      for (const id of inFlight) fleet.workers.disconnected(id);
      // why: a worker that joins meanwhile and sorts before the ones sent would take the room of one that is still restarting.
      const late = addWorker(fleet, "wrk_0", "0.11.0");

      await rollout.pause();
      await rollout.resume();
      await rollout.tick();
      await rollout.tick();

      expect(late.updateInputs).toEqual([]);
      expect(clients.filter((client) => client.updateInputs.length > 0)).toHaveLength(
        maxUnavailable + (canaryBack ? 1 : 0),
      );
    },
  );
});

// why: two operator calls can overlap, and each reads S1 before it writes; the state they leave is the one the calls made in their order, in the file and in what the rollout reports.
describe("the fleet rollout's overlapping pause, resume and now", () => {
  const halted = {
    to: GATEWAY_VERSION,
    workerId: "wrk_c",
    reason: "worker-failed" as const,
    message: "x",
    at: 0,
  };

  it.each([
    { calls: ["pause", "now"], paused: true, now: true },
    { calls: ["now", "pause"], paused: true, now: false },
    { calls: ["resume", "pause"], paused: true, now: false },
    { calls: ["pause", "resume"], paused: false, now: false },
    { calls: ["now", "resume"], paused: false, now: true },
    { calls: ["resume", "now"], paused: false, now: true },
  ] as const)("$calls leaves paused $paused and now $now", async ({ calls, paused, now }) => {
    const fleet = buildFleet();
    const file = memoryFile({ halted });
    const rollout = rolloutOver(fleet, 1, file);

    await Promise.all(calls.map((call) => rollout[call]()));

    expect({
      paused: file.record.paused === true,
      now: file.record.now !== undefined,
      reported: rollout.status().paused,
      halted: file.record.halted !== undefined,
    }).toEqual({
      paused,
      now,
      reported: paused,
      halted: !(calls as readonly string[]).includes("resume"),
    });
  });
});

describe("the fleet rollout's rest", () => {
  it("holds maxUnavailable workers at a time, the ones with the fewest leases first", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.12.0");
    const clients = {
      wrk_b: addWorker(fleet, "wrk_b", "0.11.0", 2),
      wrk_c: addWorker(fleet, "wrk_c", "0.11.0"),
      wrk_d: addWorker(fleet, "wrk_d", "0.11.0", 1),
      wrk_e: addWorker(fleet, "wrk_e", "0.11.0"),
    };
    const rollout = rolloutOver(fleet, 2);
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);

    await rollout.tick();

    expect(
      ["wrk_b", "wrk_c", "wrk_d", "wrk_e"].filter((id) => fleet.workers.view(id)?.held),
    ).toEqual(["wrk_c", "wrk_e"]);
    expect(clients.wrk_c.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(clients.wrk_e.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(clients.wrk_d.updateInputs).toEqual([]);
  });

  it("releases a worker still leased 30 minutes after its hold, skips it for the round and takes the next", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.12.0");
    const leased = addWorker(fleet, "wrk_b", "0.11.0", 1);
    addWorker(fleet, "wrk_c", "0.11.0", 2);
    const rollout = rolloutOver(fleet);
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();
    expect(fleet.workers.view("wrk_b")?.held).toBe(true);

    fleet.clock.advance(30 * 60_000 - 1);
    await rollout.tick();
    expect(fleet.workers.view("wrk_b")?.held).toBe(true);

    fleet.clock.advance(1);
    await rollout.tick();
    await rollout.tick();

    expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
    expect(fleet.workers.view("wrk_c")?.held).toBe(true);
    expect(leased.updateInputs).toEqual([]);
  });
});

describe("the fleet rollout's window", () => {
  it("releases a held worker at the window's end, lets a sent one finish and holds no other", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.12.0");
    const leased = addWorker(fleet, "wrk_b", "0.11.0", 1);
    addWorker(fleet, "wrk_c", "0.11.0", 1);
    const idle = addWorker(fleet, "wrk_d", "0.11.0");
    const later = addWorker(fleet, "wrk_e", "0.11.0", 2);
    const drained = addWorker(fleet, "wrk_f", "0.11.0");
    await fleet.workers.setDrained("wrk_f", true);
    const rollout = rolloutOver(fleet, 2, memoryFile(), "00:00-00:25");
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();
    expect(["wrk_b", "wrk_d"].filter((id) => fleet.workers.view(id)?.held)).toEqual([
      "wrk_b",
      "wrk_d",
    ]);

    fleet.clock.advance(15 * 60_000);
    await rollout.tick();

    expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
    expect(fleet.workers.view("wrk_d")?.held).toBe(true);
    fleet.workers.refresh("wrk_d", { version: GATEWAY_VERSION });
    await rollout.tick();
    await rollout.tick();
    expect(fleet.workers.view("wrk_d")?.held).not.toBe(true);
    for (const id of ["wrk_c", "wrk_e", "wrk_f"]) {
      expect(fleet.workers.view(id)?.held).not.toBe(true);
    }
    expect([leased.updateInputs, later.updateInputs, drained.updateInputs]).toEqual([[], [], []]);
    expect(idle.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });

  it.each([
    { name: "no window", window: undefined },
    { name: "a window that has closed", window: "00:00-01:00" },
  ])(
    "holds a worker skipped for its leases again the next local day with $name",
    async ({ window }) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.12.0");
      addWorker(fleet, "wrk_b", "0.11.0", 1);
      const rollout = rolloutOver(fleet, 1, memoryFile(), window);
      await rollout.tick();
      fleet.clock.advance(10 * 60_000);
      await rollout.tick();
      fleet.clock.advance(30 * 60_000);
      await rollout.tick();
      expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
      fleet.clock.advance(60 * 60_000);
      await rollout.tick();
      expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);

      fleet.clock.advance(24 * 60 * 60_000 - 100 * 60_000);
      await rollout.tick();

      expect(fleet.workers.view("wrk_b")?.held).toBe(true);
    },
  );
});

describe("the fleet rollout's pause", () => {
  it("releases every hold on pause and holds and sends nothing more, also after a restart", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.12.0");
    const sent = addWorker(fleet, "wrk_b", "0.11.0");
    addWorker(fleet, "wrk_c", "0.11.0", 1);
    const waiting = addWorker(fleet, "wrk_d", "0.11.0", 2);
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 2, file);
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();
    expect(["wrk_b", "wrk_c"].filter((id) => fleet.workers.view(id)?.held)).toEqual([
      "wrk_b",
      "wrk_c",
    ]);

    await rollout.pause();

    for (const id of ["wrk_b", "wrk_c", "wrk_d"]) {
      expect(fleet.workers.view(id)?.held).not.toBe(true);
    }
    fleet.clock.advance(60_000);
    await rollout.tick();
    await rolloutOver(fleet, 2, file).tick();
    for (const id of ["wrk_b", "wrk_c", "wrk_d"]) {
      expect(fleet.workers.view(id)?.held).not.toBe(true);
    }
    expect(sent.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(waiting.updateInputs).toEqual([]);
  });
});

// why: the one request only `wrk_a` can serve, queued while the worker is leased, under the running rollout and its ticks.
async function queuedForTheRolledWorker() {
  const fleet = buildFleet();
  const worker = addWorker(fleet, "wrk_a", "0.11.0", 1);
  worker.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
  const rejected: unknown[] = [];
  fleet.eventBus.subscribe("lease.rejected", (event) => rejected.push(event.payload));
  const rollout = rolloutOver(fleet);
  const ticks = startFleetRolloutTicks({
    clock: fleet.clock,
    eventBus: fleet.eventBus,
    logger: new NoopLogger(),
    rollout,
    workers: fleet.workers,
  });
  onTestFinished(() => ticks.dispose());
  await rollout.tick();
  const request = fleet.coordinator.request(REQUEST, requestOptions());
  const state = promiseState(request);
  await tick(64);
  return { fleet, rejected, request, rollout, state, worker };
}

type Queued = Awaited<ReturnType<typeof queuedForTheRolledWorker>>;

// why: the worker goes idle, is sent its update and drops for the restart.
async function restartForUpdate({ fleet, rejected, state, worker }: Queued): Promise<void> {
  fleet.workers.refresh("wrk_a", { leases: [] });
  await tick(64);
  expect(worker.updateInputs).toContainEqual({ version: GATEWAY_VERSION });
  // why: a read before the restart still shows the old release, which ends nothing.
  fleet.workers.refresh("wrk_a", { health: "running" });
  fleet.workers.disconnected("wrk_a");
  await tick(64);
  expect(state.state).toBe("pending");
  expect(rejected).toEqual([]);
}

async function refusesForNoCapacity(
  request: Promise<unknown>,
  state: { readonly state: string },
): Promise<void> {
  await tick(64);
  expect(state.state).toBe("rejected");
  await expect(request).rejects.toMatchObject({ code: "NO_CAPACITY" });
}

async function comesBack({ fleet, request, state }: Queued) {
  fleet.workers.connected("wrk_a", undefined, GATEWAY_VERSION);
  await tick(64);
  expect(state.state).toBe("pending");
  connectWorker(fleet.workers, "wrk_a", { refreshOnly: true });
  const grant = await request;
  await tick(64);
  return grant;
}

async function returns(queued: Queued): Promise<void> {
  const { fleet } = queued;
  const grant = await comesBack(queued);
  expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
  await expect(fleet.coordinator.renew(grant.lease.id, undefined)).resolves.toMatchObject({
    id: grant.lease.id,
  });
  // why: the restart is over, so the next absence is an ordinary one.
  fleet.workers.disconnected("wrk_a");
  const later = fleet.coordinator.request(REQUEST, requestOptions({ requesterId: "agent-2" }));
  await refusesForNoCapacity(later, promiseState(later));
}

async function pauses({ fleet, rollout, state }: Queued): Promise<void> {
  await rollout.pause();
  await tick(64);
  expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
  expect(state.state).toBe("pending");
}

async function neverReturns({ fleet, request, rollout, state }: Queued): Promise<void> {
  fleet.clock.advance(30 * 60_000);
  await tick(64);
  await rollout.tick();
  await refusesForNoCapacity(request, state);
}

describe("a queued request that only the worker being rolled can serve", () => {
  it.each<[string, (queued: Queued) => Promise<void>]>([
    ["returns", returns],
    [
      "returns after a pause",
      async (queued) => {
        await pauses(queued);
        await returns(queued);
      },
    ],
    ["never returns", neverReturns],
    [
      "never returns after a pause",
      async (queued) => {
        await pauses(queued);
        await neverReturns(queued);
      },
    ],
    [
      "is drained while away",
      async ({ fleet, request, rollout, state }) => {
        await rollout.pause();
        await fleet.workers.setDrained("wrk_a", true);
        await refusesForNoCapacity(request, state);
      },
    ],
    [
      "returns while the only other worker cannot provision it",
      async (queued) => {
        const { fleet, state } = queued;
        const other = new ScriptedWorkerClient();
        other.requestLeaseDefault = {
          error: new SimlockError("PROVISION_FAILED", "domain", "no room on disk", {}),
          kind: "error",
        };
        fleet.directory.add("wrk_b", other);
        connectWorker(fleet.workers, "wrk_b");
        await tick(64);
        expect(other.calls).toContainEqual(expect.stringContaining("lease.request"));
        expect(state.state).toBe("pending");
        await expect(comesBack(queued)).resolves.toBeDefined();
      },
    ],
  ])(
    "waits through the restart the rollout asked for, until it ends: the worker %s",
    async (_ending, ends) => {
      const queued = await queuedForTheRolledWorker();
      await restartForUpdate(queued);
      await ends(queued);
    },
  );

  it("still waits when the uplink is lost on the update call itself", async () => {
    const queued = await queuedForTheRolledWorker();
    queued.worker.updateFailWith = new SimlockError(
      "DAEMON_CONNECTION_LOST",
      "transport",
      "gone",
      {},
    );
    await restartForUpdate(queued);
    await returns(queued);
  });

  it("does not wait for an incompatible worker being caught up: not while it is connected, and not once it drops having never been read", async () => {
    const protocol = { gateway: { min: 7, max: 7 }, worker: { min: 5, max: 5 } };
    for (const ending of ["connected, read before", "dropped, never read"] as const) {
      const fleet = buildFleet();
      if (ending === "connected, read before") addWorker(fleet, "wrk_a", "0.11.0");
      const client = new ScriptedWorkerClient();
      fleet.directory.add("wrk_a", client);
      fleet.workers.incompatible("wrk_a", undefined, protocol, "0.11.0");
      await rolloutOver(fleet).tick();
      expect(client.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
      if (ending === "dropped, never read") fleet.workers.disconnected("wrk_a");

      const request = fleet.coordinator.request(REQUEST, requestOptions());
      await refusesForNoCapacity(request, promiseState(request));
    }
  });

  it("does not wait for a worker that drops before it is sent its update", async () => {
    const { fleet, request, state, worker } = await queuedForTheRolledWorker();
    fleet.workers.disconnected("wrk_a");
    await refusesForNoCapacity(request, state);
    expect(worker.updateInputs).toEqual([]);
  });
});

describe("the fleet rollout's failures", () => {
  const failure = (to: string, at: number) => ({
    stage: "restarting" as const,
    from: "0.11.0",
    to,
    message: "npm exploded",
    at,
  });

  it("halts worker-failed on a failure of the gateway's version dated at or after the send, once and across a restart, and ignores any other", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const next = addWorker(fleet, "wrk_b", "0.11.0");
    fleet.clock.advance(1_000);
    const sentAt = fleet.clock.now();
    fleet.workers.refresh("wrk_a", { lastUpdateFailure: failure(GATEWAY_VERSION, sentAt - 1) });
    const file = memoryFile();
    const halts: unknown[] = [];
    fleet.eventBus.subscribe("fleet.update-halted", (event) => halts.push(event.payload));
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    await rollout.tick();
    expect(file.record.halted).toBeUndefined();
    fleet.clock.advance(1_000);
    fleet.workers.refresh("wrk_a", { lastUpdateFailure: failure("0.13.0", fleet.clock.now()) });
    await rollout.tick();
    expect(file.record.halted).toBeUndefined();

    fleet.workers.refresh("wrk_a", { lastUpdateFailure: failure(GATEWAY_VERSION, sentAt) });
    await rollout.tick();
    await rollout.tick();

    const message = "worker wrk_a failed to update (restarting): npm exploded";
    expect(file.record.halted).toMatchObject({
      to: GATEWAY_VERSION,
      workerId: "wrk_a",
      reason: "worker-failed",
      message,
    });
    expect(halts).toEqual([
      { to: GATEWAY_VERSION, workerId: "wrk_a", reason: "worker-failed", message },
    ]);
    expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
    fleet.clock.advance(10 * 60_000);
    await rolloutOver(fleet, 1, file).tick();
    expect(next.updateInputs).toEqual([]);
    expect(fleet.workers.view("wrk_b")?.held).not.toBe(true);
  });
});

describe("the fleet rollout's gateway failures", () => {
  const gatewayFailure = (from: string) => ({
    from,
    to: "0.13.0",
    stage: "installing" as const,
    at: 1,
  });

  it("halts gateway-failed once, with no worker, when the gateway starts with its update pending or its updater reports a failure while it runs, and ignores a failure of another version and an update that began while it runs", async () => {
    const message = "the gateway failed to update to 0.13.0 (installing)";
    const setups: Array<{
      initial: FleetRolloutRecord;
      reported?: FleetRolloutRecord;
      halts: boolean;
    }> = [
      { initial: { pending: { from: GATEWAY_VERSION, to: "0.13.0" } }, halts: true },
      { initial: {}, reported: { failed: gatewayFailure(GATEWAY_VERSION) }, halts: true },
      { initial: {}, reported: { failed: gatewayFailure("0.11.0") }, halts: false },
      {
        initial: {},
        reported: { pending: { from: GATEWAY_VERSION, to: "0.13.0" } },
        halts: false,
      },
    ];
    for (const setup of setups) {
      const fleet = buildFleet();
      const behind = addWorker(fleet, "wrk_a", "0.11.0");
      const file = memoryFile(setup.initial);
      const halts: unknown[] = [];
      fleet.eventBus.subscribe("fleet.update-halted", (event) => halts.push(event.payload));
      const rollout = rolloutOver(fleet, 1, file);
      if (setup.reported !== undefined) {
        await rollout.tick();
        file.record = { ...file.record, ...setup.reported };
        behind.updateInputs.length = 0;
      }
      await rollout.tick();
      await rollout.tick();

      if (!setup.halts) {
        expect(file.record.halted).toBeUndefined();
        expect(halts).toEqual([]);
        continue;
      }
      expect(file.record.halted).toMatchObject({
        to: "0.13.0",
        workerId: null,
        reason: "gateway-failed",
        message,
      });
      expect(halts).toEqual([{ to: "0.13.0", workerId: null, reason: "gateway-failed", message }]);
      expect(behind.updateInputs).toEqual([]);
      expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
    }
  });
});

describe("the fleet rollout's own update failing", () => {
  it("does not halt for a pending update whose updater still runs beside a gateway started again, and halts once that one failed", async () => {
    const fleet = buildFleet();
    const pending = { from: GATEWAY_VERSION, to: "0.13.0" };
    const file = memoryFile({ pending });
    let ready = false;
    const rollout = rolloutOver(fleet, 1, file, undefined, {
      update: { ready: () => ready, requireInstall: async () => {}, start: async () => true },
    });
    await rollout.tick();
    expect(file.record).toEqual({ pending });

    ready = true;
    file.record = { failed: { from: GATEWAY_VERSION, to: "0.13.0", stage: "installing" } };
    await rollout.tick();
    expect(file.record.halted).toMatchObject({ reason: "gateway-failed", to: "0.13.0" });
  });

  it("halts gateway-failed in the tick that started the update, when the launch failed before it returned", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", GATEWAY_VERSION);
    const file = memoryFile();
    const halts: unknown[] = [];
    fleet.eventBus.subscribe("fleet.update-halted", (event) => halts.push(event.payload));
    const rollout = rolloutOver(fleet, 1, file, undefined, {
      step: () => ({ ok: true, to: "0.13.0" }),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: async () => {
          file.record = {
            ...file.record,
            failed: { from: GATEWAY_VERSION, to: "0.13.0", stage: "installing" },
          };
          return true;
        },
      },
    });

    await rollout.tick();
    await tick(64);

    expect(file.record.halted).toMatchObject({ reason: "gateway-failed", workerId: null });
    expect(halts).toHaveLength(1);
  });
});

describe("the fleet rollout's operations", () => {
  it("lists S2's sent workers in status: when each was sent and came back, when the first came back, and how many were sent", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    addWorker(fleet, "wrk_b", "0.11.0", 1);
    const rollout = rolloutOver(fleet);
    const sentAt = fleet.clock.now();
    await rollout.tick();

    expect(rollout.status()).toMatchObject({
      firstBackAt: null,
      sentCount: 1,
      sent: [{ workerId: "wrk_a", at: sentAt, backAt: null }],
    });

    fleet.clock.advance(3 * 60_000);
    fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
    await rollout.tick();

    expect(rollout.status()).toMatchObject({
      firstBackAt: sentAt + 3 * 60_000,
      sentCount: 1,
      sent: [{ workerId: "wrk_a", at: sentAt, backAt: sentAt + 3 * 60_000 }],
    });
  });

  it("reports its holds, skips and halt in status, and now opens a closed window until pause drops it while resume clears a halt and a pause", async () => {
    const fleet = buildFleet();
    const refusing = addWorker(fleet, "wrk_a", "0.11.0");
    refusing.updateFailWith = new SimlockError("UPDATE_SHARED_INSTALL", "domain", "not here", {});
    addWorker(fleet, "wrk_b", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file, "01:00-02:00");
    await rollout.tick();
    expect(rollout.status().held).toEqual([]);

    await rollout.now();
    await rollout.tick();
    await rollout.tick();

    expect(rollout.status()).toMatchObject({
      paused: false,
      halted: null,
      held: [{ workerId: "wrk_b" }],
      skipped: [{ workerId: "wrk_a", reason: "shared-install" }],
    });
    expect(file.record.now).toBeDefined();
    await rollout.pause();
    expect(rollout.status()).toMatchObject({ paused: true, held: [] });
    expect(file.record.now).toBeUndefined();
    await rollout.resume();
    expect(rollout.status().paused).toBe(false);
    expect(file.record.paused).toBeUndefined();

    file.record = {
      ...file.record,
      failed: { from: GATEWAY_VERSION, to: "0.13.0", stage: "installing" },
    };
    await rollout.tick();
    expect(rollout.status().halted).toMatchObject({ reason: "gateway-failed" });
    await rollout.resume();
    await rollout.tick();
    expect(rollout.status().halted).toBeNull();
    expect(file.record.halted).toBeUndefined();
    expect(file.record.failed).toBeUndefined();
  });
});

const SKIPPING = {
  UPDATE_UNSUPPORTED_INSTALL: "unsupported-install",
  UPDATE_SHARED_INSTALL: "shared-install",
  UPDATE_RESOLVE_FAILED: "resolve-failed",
  UPDATE_DOWNGRADE: "workers-behind",
  UPDATE_DATABASE_NEWER: "database-newer",
} as const;
const JOINED_AUTO = {
  policy: "latest",
  window: null,
  minAgeMs: 0,
  managedBy: "gateway",
  lastUpdate: null,
  lastSkip: null,
  paused: false,
  halted: null,
} as const;

describe("the fleet rollout's refusals", () => {
  it.each([
    "UPDATE_UNSUPPORTED_INSTALL",
    "UPDATE_SHARED_INSTALL",
    "UPDATE_RESOLVE_FAILED",
    "UPDATE_DOWNGRADE",
    "UPDATE_DATABASE_NEWER",
  ] as const)(
    "skips a worker that refuses its update with %s, shows the skip on its view until the round ends, halts nothing and takes the next",
    async (code) => {
      const fleet = buildFleet();
      const refusing = addWorker(fleet, "wrk_a", "0.11.0");
      refusing.updateFailWith = new SimlockError(code, "domain", "not here", {});
      fleet.workers.refresh("wrk_a", { autoUpdate: JOINED_AUTO });
      const next = addWorker(fleet, "wrk_b", "0.11.0");
      const file = memoryFile();
      const rollout = rolloutOver(fleet, 1, file);

      await rollout.tick();
      await rollout.tick();

      expect(
        fleet.workers.view("wrk_a")?.autoUpdate?.lastSkip,
        "the worker's view says it",
      ).toEqual({
        to: GATEWAY_VERSION,
        reason: SKIPPING[code],
        message: "not here",
        at: fleet.clock.now(),
      });
      fleet.workers.refresh("wrk_a", { autoUpdate: JOINED_AUTO });
      expect(fleet.workers.view("wrk_a")?.autoUpdate?.lastSkip?.reason, "a read keeps it").toBe(
        SKIPPING[code],
      );

      expect(file.record.halted).toBeUndefined();
      expect(fleet.workers.view("wrk_a")?.held).not.toBe(true);
      expect(fleet.workers.view("wrk_b")?.held).toBe(true);
      expect(next.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
      expect(refusing.updateInputs).toHaveLength(1);

      refusing.updateFailWith = undefined;
      fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION, health: "running" });
      // why: a sent worker is seen back by a tick within its 30 minutes; one first seen past them is not back in time.
      await rollout.tick();
      fleet.clock.advance(23 * 60 * 60_000);
      await rollout.tick();
      fleet.clock.advance(60 * 60_000);
      await rollout.tick();
      expect(
        fleet.workers.view("wrk_a")?.autoUpdate?.lastSkip,
        "the round's end takes it away",
      ).toBeNull();
    },
  );

  it("halts when a worker refuses a release nobody can prove to be ours, with the reason in its status, and goes on after a resume", async () => {
    const fleet = buildFleet();
    const canary = addWorker(fleet, "wrk_a", "0.11.0");
    addWorker(fleet, "wrk_b", "0.11.0");
    canary.updateFailWith = new SimlockError("UPDATE_NOT_VERIFIED", "domain", "npm has none", {});
    const rollout = rolloutOver(fleet, 1, memoryFile());

    await rollout.tick();
    await rollout.tick();
    expect(rollout.report()).toMatchObject({
      step: "halted",
      halted: {
        to: GATEWAY_VERSION,
        workerId: "wrk_a",
        reason: "worker-failed",
        message: expect.stringContaining("(UPDATE_NOT_VERIFIED): npm has none"),
      },
    });
    expect(canary.updateInputs).toHaveLength(1);

    canary.updateFailWith = undefined;
    await rollout.resume();
    await rollout.tick();
    expect(rollout.status().halted).toBeNull();
    expect(canary.updateInputs).toHaveLength(2);
  });

  it("sends again next tick after a lost uplink (DAEMON_STOPPING or DAEMON_CONNECTION_LOST), halts worker-failed on INTERNAL and counts a call that times out at 90 s as sent", async () => {
    for (const code of ["DAEMON_STOPPING", "DAEMON_CONNECTION_LOST"] as const) {
      const lost = buildFleet();
      const client = addWorker(lost, "wrk_a", "0.11.0");
      client.updateFailWith = new SimlockError(code, "transport", "gone", {});
      const lostFile = memoryFile();
      const again = rolloutOver(lost, 1, lostFile);
      await again.tick();
      client.updateFailWith = undefined;
      await again.tick();
      expect(client.updateInputs).toHaveLength(2);
      expect(lostFile.record.halted).toBeUndefined();
      expect(lost.workers.view("wrk_a")?.held).toBe(true);
    }

    const broken = buildFleet();
    addWorker(broken, "wrk_a", "0.11.0").updateFailWith = new SimlockError(
      "INTERNAL",
      "domain",
      "boom",
      {},
    );
    const file = memoryFile();
    await rolloutOver(broken, 1, file).tick();
    expect(file.record.halted).toMatchObject({
      workerId: "wrk_a",
      reason: "worker-failed",
      message: "worker wrk_a refused its update (INTERNAL): boom",
    });
    expect(broken.workers.view("wrk_a")?.held).not.toBe(true);

    // why: a refused worker is not restarting, so its later absence keeps no request waiting.
    for (const code of ["INTERNAL", "UPDATE_UNSUPPORTED_INSTALL"] as const) {
      const refused = buildFleet();
      addWorker(refused, "wrk_a", "0.11.0").updateFailWith = new SimlockError(
        code,
        "domain",
        "no",
        {},
      );
      await rolloutOver(refused).tick();
      refused.workers.disconnected("wrk_a");
      const later = refused.coordinator.request(REQUEST, requestOptions());
      const laterState = promiseState(later);
      await tick(64);
      expect(laterState.state).toBe("rejected");
      await expect(later).rejects.toMatchObject({ code: "NO_CAPACITY" });
    }

    const verbose = buildFleet();
    addWorker(verbose, "wrk_a", "0.11.0").updateFailWith = new SimlockError(
      "INTERNAL",
      "domain",
      "x".repeat(5_000),
      {},
    );
    const verboseFile = memoryFile();
    const verboseHalts: Array<{ message: string }> = [];
    verbose.eventBus.subscribe("fleet.update-halted", (event) => verboseHalts.push(event.payload));
    await rolloutOver(verbose, 1, verboseFile).tick();
    expect(verboseFile.record.halted?.message).toHaveLength(2_000);
    expect(verboseHalts.map((halt) => halt.message.length)).toEqual([2_000]);

    const silent = buildFleet();
    const quiet = addWorker(silent, "wrk_a", "0.11.0");
    quiet.hangingCalls.add("daemon.update");
    const quietFile = memoryFile();
    const quietRollout = rolloutOver(silent, 1, quietFile);
    const first = quietRollout.tick();
    const firstState = promiseState(first);
    await tick(64);
    silent.clock.advance(89_999);
    await tick(64);
    expect(firstState.state).toBe("pending");
    await advanceUntil(silent.clock, first, { stepMs: 1, withinMs: 1 });
    await quietRollout.tick();
    expect(quiet.updateInputs).toHaveLength(1);
    expect(quietFile.record.halted).toBeUndefined();
    expect(silent.workers.view("wrk_a")?.held).toBe(true);
  });
});

describe("the fleet rollout's sends", () => {
  it("counts a worker as sent only once its call was made: one with no client yet is never halted for it and is sent when its client is there", async () => {
    const fleet = buildFleet();
    connectWorker(fleet.workers, "wrk_a", {});
    fleet.workers.refresh("wrk_a", { version: "0.11.0" });
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);

    await rollout.tick();
    fleet.clock.advance(31 * 60_000);
    await rollout.tick();

    expect(file.record.halted).toBeUndefined();
    const client = new ScriptedWorkerClient();
    fleet.directory.add("wrk_a", client);
    await rollout.tick();
    expect(client.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });

  it.each(["a refused update", "pause", "a drain", "the window closing", "a stop"] as const)(
    "starts no call to the next worker and holds none beyond those already held after %s ended the rollout in the middle of a tick",
    async (ending) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_x", GATEWAY_VERSION);
      const first = addWorker(fleet, "wrk_a", "0.11.0");
      const second = addWorker(fleet, "wrk_b", "0.11.0");
      const file = memoryFile();
      // why: the fake clock starts at minute 0, so this window is open at the soak's end (minute 10) and closed 6 minutes later.
      const rollout = rolloutOver(
        fleet,
        2,
        file,
        ending === "the window closing" ? "00:00-00:15" : undefined,
      );
      await rollout.tick();
      fleet.clock.advance(10 * 60_000);
      const during: Record<string, () => Promise<void>> = {
        pause: () => rollout.pause(),
        "a drain": async () => {
          await fleet.workers.setDrained("wrk_b", true);
        },
        "the window closing": async () => fleet.clock.advance(6 * 60_000),
        "a stop": async () => rollout.stop(),
      };
      const act = during[ending];
      if (act === undefined) {
        first.updateFailWith = new SimlockError("INTERNAL", "domain", "boom", {});
      } else {
        first.updateDaemon = async () => {
          await act();
          return first.updateAnswer;
        };
      }

      await rollout.tick();

      expect(second.updateInputs).toEqual([]);
      // why: only a refusal or a pause releases the worker already sent; after a drain, a closed window or a stop it is in flight and stays held.
      const released = act === undefined || ending === "pause" ? ["wrk_a", "wrk_b"] : ["wrk_b"];
      for (const id of released) {
        expect(fleet.workers.view(id)?.held).not.toBe(true);
      }
    },
  );

  it("keeps a sent worker that disconnects in flight: its hold stays, no worker beyond maxUnavailable is held, and nothing is announced or started for the gateway", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_x", GATEWAY_VERSION);
    addWorker(fleet, "wrk_a", "0.11.0");
    addWorker(fleet, "wrk_b", "0.11.0");
    const third = addWorker(fleet, "wrk_c", "0.11.0");
    const finished: unknown[] = [];
    fleet.eventBus.subscribe("fleet.update-finished", (event) => finished.push(event.payload));
    const rollout = rolloutOver(fleet, 2, memoryFile({ lastUpdate: { to: GATEWAY_VERSION } }));
    await rollout.tick();
    fleet.clock.advance(10 * 60_000);
    await rollout.tick();
    expect(["wrk_a", "wrk_b"].every((id) => fleet.workers.view(id)?.held === true)).toBe(true);

    fleet.workers.disconnected("wrk_a");
    await rollout.tick();

    expect(fleet.workers.view("wrk_a")?.held).toBe(true);
    expect(fleet.workers.view("wrk_c")?.held).not.toBe(true);
    expect(third.updateInputs).toEqual([]);

    fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION });
    fleet.workers.refresh("wrk_c", { version: GATEWAY_VERSION });
    fleet.workers.disconnected("wrk_b");
    await rollout.tick();
    expect(finished).toEqual([]);
  });
});

describe("the fleet rollout's end", () => {
  it("announces fleet.update-finished once, when the gateway updated itself and every counted worker reached its version, not again after a restart", async () => {
    const stamp = { from: "0.11.0", to: GATEWAY_VERSION, at: 1 };
    const run = async (file: ReturnType<typeof memoryFile>) => {
      const fleet = buildFleet();
      const finished: unknown[] = [];
      fleet.eventBus.subscribe("fleet.update-finished", (event) => finished.push(event.payload));
      addWorker(fleet, "wrk_a", "0.11.0");
      addWorker(fleet, "wrk_b", "0.11.0");
      const rollout = rolloutOver(fleet, 1, file);
      await rollout.tick();
      fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
      await rollout.tick();
      fleet.clock.advance(10 * 60_000);
      await rollout.tick();
      expect(finished).toEqual([]);
      fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION });
      await rollout.tick();
      await rollout.tick();
      return { finished, fleet };
    };

    const ownUpdate = memoryFile({ lastUpdate: stamp });
    const first = await run(ownUpdate);
    expect(first.finished).toEqual([{ to: GATEWAY_VERSION, workers: 2 }]);
    expect(ownUpdate.record.announced).toBe(GATEWAY_VERSION);
    await rolloutOver(first.fleet, 1, ownUpdate).tick();
    expect(first.finished).toHaveLength(1);

    expect((await run(memoryFile())).finished).toEqual([]);
  });
});

describe("the fleet rollout's catch-up", () => {
  it("updates an incompatible worker behind the gateway at once, once, unless it is drained or not behind", async () => {
    const fleet = buildFleet();
    const protocol = { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } };
    const clients = new Map<string, ScriptedWorkerClient>();
    for (const id of ["wrk_a", "wrk_b"]) {
      const client = new ScriptedWorkerClient();
      clients.set(id, client);
      fleet.directory.add(id, client);
      fleet.workers.incompatible(id, undefined, protocol, "0.10.0");
    }
    await fleet.workers.setDrained("wrk_b", true);
    const level = new ScriptedWorkerClient();
    fleet.directory.add("wrk_c", level);
    fleet.workers.incompatible("wrk_c", undefined, protocol, GATEWAY_VERSION);
    const rollout = rolloutOver(fleet);

    await rollout.tick();
    await rollout.tick();

    expect(clients.get("wrk_a")?.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(clients.get("wrk_b")?.updateInputs).toEqual([]);
    expect(level.updateInputs).toEqual([]);
  });

  it("sends an incompatible worker that refused with a skip code no more in the round, on a tick or a restart mark, and again in the next round", async () => {
    const fleet = buildFleet();
    const protocol = { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } };
    const client = new ScriptedWorkerClient();
    client.updateFailWith = new SimlockError("UPDATE_SHARED_INSTALL", "domain", "shared", {});
    fleet.directory.add("wrk_a", client);
    fleet.workers.incompatible("wrk_a", undefined, protocol, "0.10.0");
    const rollout = rolloutOver(fleet);

    await rollout.tick();
    fleet.workers.setRestarting("wrk_a", GATEWAY_VERSION);
    await rollout.tick();
    await rollout.tick();

    expect(client.updateInputs).toHaveLength(1);
    expect(rollout.status().skipped).toEqual([{ workerId: "wrk_a", reason: "shared-install" }]);

    fleet.clock.advance(60 * 60_000);
    await rollout.tick();
    fleet.clock.advance(23 * 60 * 60_000 + 30 * 60_000);
    await rollout.tick();
    await rollout.tick();

    expect(client.updateInputs).toHaveLength(2);
  });

  it("updates an incompatible worker behind the gateway that still lists the leases of its earlier session", async () => {
    const fleet = buildFleet();
    const protocol = { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } };
    const client = addWorker(fleet, "wrk_a", "0.10.0", 1);
    expect(fleet.workers.view("wrk_a")?.leases).toHaveLength(1);
    fleet.workers.incompatible("wrk_a", undefined, protocol, "0.10.0");
    const rollout = rolloutOver(fleet);

    await rollout.tick();

    expect(client.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });

  it.each([
    {
      name: "halted",
      record: {
        halted: {
          to: GATEWAY_VERSION,
          workerId: null,
          reason: "gateway-failed" as const,
          message: "no",
          at: 1,
        },
      },
    },
    { name: "paused", record: { paused: true as const } },
  ])(
    "updates no incompatible worker behind the gateway while the rollout is $name",
    async ({ record }) => {
      const fleet = buildFleet();
      const client = new ScriptedWorkerClient();
      fleet.directory.add("wrk_a", client);
      fleet.workers.incompatible(
        "wrk_a",
        undefined,
        { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } },
        "0.10.0",
      );

      await rolloutOver(fleet, 1, memoryFile(record)).tick();

      expect(client.updateInputs).toEqual([]);
    },
  );
});

describe("the fleet rollout's ticks", () => {
  it.each([
    { name: "on each view change", window: undefined, act: "connect" },
    { name: "every 5 minutes", window: "00:05-01:00", act: "advance" },
  ] as const)("runs a tick $name", async ({ window, act }) => {
    const fleet = buildFleet();
    const rollout = rolloutOver(fleet, 1, memoryFile(), window);
    let canary: ScriptedWorkerClient | undefined;
    if (act === "advance") canary = addWorker(fleet, "wrk_a", "0.11.0");
    const ticks = startFleetRolloutTicks({
      clock: fleet.clock,
      eventBus: fleet.eventBus,
      logger: new NoopLogger(),
      rollout,
      workers: fleet.workers,
    });
    onTestFinished(() => ticks.dispose());
    await tick(64);
    expect(canary?.updateInputs ?? []).toEqual([]);

    if (act === "connect") canary = addWorker(fleet, "wrk_a", "0.11.0");
    else fleet.clock.advance(5 * 60_000 - 1);
    await tick(64);
    expect(canary?.updateInputs).toEqual(act === "advance" ? [] : [{ version: GATEWAY_VERSION }]);
    if (act === "advance") {
      fleet.clock.advance(1);
      await tick(64);
    }

    expect(canary?.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });

  it("arms the next tick 5 minutes after each one", async () => {
    const fleet = buildFleet();
    let ticksRun = 0;
    const ticks = startFleetRolloutTicks({
      clock: fleet.clock,
      eventBus: fleet.eventBus,
      logger: new NoopLogger(),
      rollout: {
        tick: async () => {
          ticksRun += 1;
        },
      },
      workers: fleet.workers,
    });
    onTestFinished(() => ticks.dispose());

    for (const expected of [1, 2, 3]) {
      fleet.clock.advance(5 * 60_000 - 1);
      await tick(64);
      expect(ticksRun).toBe(expected - 1);
      fleet.clock.advance(1);
      await tick(64);
      expect(ticksRun).toBe(expected);
    }
  });
});

describe("the fleet rollout's tick runner", () => {
  const gated = () => {
    const releases: (() => void)[] = [];
    const started: number[] = [];
    return {
      releases,
      started,
      rollout: {
        tick: () =>
          new Promise<void>((resolve) => {
            started.push(started.length + 1);
            releases.push(resolve);
          }),
      },
    };
  };

  it("runs exactly one more tick after a tick during which changes arrived, however many, and no more after it", async () => {
    const fleet = buildFleet();
    const { releases, rollout, started } = gated();
    const ticks = startFleetRolloutTicks({
      clock: fleet.clock,
      eventBus: fleet.eventBus,
      logger: new NoopLogger(),
      rollout,
      workers: fleet.workers,
    });
    onTestFinished(() => ticks.dispose());

    fleet.workers.connected("wrk_a", undefined, "0.11.0");
    await tick(64);
    expect(started).toEqual([1]);
    fleet.workers.connected("wrk_b", undefined, "0.11.0");
    fleet.workers.connected("wrk_c", undefined, "0.11.0");
    await tick(64);
    expect(started).toEqual([1]);

    releases[0]?.();
    await tick(64);
    expect(started).toEqual([1, 2]);
    releases[1]?.();
    await tick(64);
    expect(started).toEqual([1, 2]);
  });

  it("runs no tick, on the clock or on a view change, once disposed, and starts no second tick for a change that arrived during the running one", async () => {
    const fleet = buildFleet();
    const { releases, rollout, started } = gated();
    const ticks = startFleetRolloutTicks({
      clock: fleet.clock,
      eventBus: fleet.eventBus,
      logger: new NoopLogger(),
      rollout,
      workers: fleet.workers,
    });
    fleet.workers.connected("wrk_a", undefined, "0.11.0");
    await tick(64);
    fleet.workers.connected("wrk_b", undefined, "0.11.0");
    ticks.dispose();
    releases[0]?.();
    await tick(64);
    fleet.clock.advance(10 * 5 * 60_000);
    fleet.workers.connected("wrk_c", undefined, "0.11.0");
    await tick(64);

    expect(started).toEqual([1]);
  });
});

describe("the fleet rollout's now", () => {
  it.each([
    { name: "every worker reached the gateway's version", refuses: false },
    { name: "the only worker behind refused its update", refuses: true },
  ])("drops now once a tick finds nothing it may start: $name", async ({ refuses }) => {
    const fleet = buildFleet();
    const client = addWorker(fleet, "wrk_a", "0.11.0");
    if (refuses) {
      client.updateFailWith = new SimlockError("UPDATE_SHARED_INSTALL", "domain", "shared", {});
    }
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file, "01:00-02:00");
    await rollout.now();
    await rollout.tick();
    expect(file.record.now).toBeDefined();

    if (!refuses) {
      fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
      await rollout.tick();
    }
    await rollout.tick();

    expect(file.record.now).toBeUndefined();
  });
});

describe("the fleet rollout's now window", () => {
  it.each([
    { afterMs: 24 * 60 * 60_000 - 1, held: true },
    { afterMs: 24 * 60 * 60_000, held: false },
  ])(
    "opens a closed window for 24 hours: a tick $afterMs ms after now holds a worker behind: $held",
    async ({ afterMs, held }) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const rollout = rolloutOver(fleet, 1, memoryFile(), "01:00-02:00");
      await rollout.now();
      fleet.clock.advance(afterMs);

      await rollout.tick();

      expect(fleet.workers.view("wrk_a")?.held === true).toBe(held);
    },
  );
});
