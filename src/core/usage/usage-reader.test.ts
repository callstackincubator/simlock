import { afterEach, describe, expect, it } from "vitest";

import { createUsageReader, type UsageReader, type UsageReaderDeps } from "./index.js";
import {
  capacity,
  readHistoryEvents,
  DAY,
  granted,
  HOUR,
  MIN,
  rejected,
  released,
  removeUsageRigs,
  requested,
  T0,
  usageRig,
  type UsageRig,
  type UsageRigOptions,
} from "../../history/testing.js";
import { eventPayload } from "../../test-support/events.js";

const readers: UsageReader[] = [];
const rigs: UsageRig[] = [];

afterEach(async () => {
  await Promise.all(readers.splice(0).map((reader) => reader.stop()));
  await Promise.all(rigs.splice(0).map((rig) => rig.close()));
  await removeUsageRigs();
});

async function setup(options: UsageRigOptions & { readonly deps?: Partial<UsageReaderDeps> } = {}) {
  const rig = await usageRig(options);
  rigs.push(rig);
  const reader = createUsageReader(rig.deps(options.deps));
  readers.push(reader);
  const usage = async (from: number, to: number) => {
    const result = await reader.get({ from, to });
    expect(result.kind).toBe("figures");
    if (result.kind !== "figures") throw new Error(`expected figures, got ${result.kind}`);
    return result.usage;
  };
  return { reader, rig, usage };
}

const NONE = { count: 0, max: null, p50: null, p95: null };

describe("usage reader: requests, grants and samples", () => {
  it("counts a request granted, held and released as one request, one grant, and one sample each of wait, held and turnaround, with the milliseconds the events were stamped apart and no failure", async () => {
    const { rig, usage } = await setup();
    rig.emit("lease.requested", requested("R1"));
    rig.at(T0 + 400);
    rig.emit("lease.granted", granted("L1", "R1"));
    rig.at(T0 + 1_900);
    rig.emit("lease.released", released("L1"));

    const { totals } = await usage(T0, T0 + HOUR);

    expect(totals).toMatchObject({ granted: 1, requests: 1, bySource: { warm: 1 } });
    expect(totals.failures).toEqual({ byEvent: {} });
    expect(totals.wait).toEqual({ count: 1, max: 400, p50: 400, p95: 400 });
    expect(totals.held).toEqual({ count: 1, max: 1_500, p50: 1_500, p95: 1_500 });
    expect(totals.turnaround).toEqual({ count: 1, max: 1_900, p50: 1_900, p95: 1_900 });
  });

  it("reports wait p50, p95 and max by nearest rank over twenty known waits, and null with count 0 over none", async () => {
    const { rig, usage } = await setup();
    for (let index = 1; index <= 20; index += 1) {
      rig.emit("lease.requested", requested(`R${index}`));
    }
    for (let index = 1; index <= 20; index += 1) {
      rig.at(T0 + index * 1_000);
      rig.emit("lease.granted", granted(`L${index}`, `R${index}`));
    }

    const { totals } = await usage(T0, T0 + HOUR);

    expect(totals.wait).toEqual({ count: 20, max: 20_000, p50: 10_000, p95: 19_000 });
    expect(totals.held).toEqual(NONE);
    expect(totals.turnaround).toEqual(NONE);
    expect(totals.provisioning).toEqual(NONE);
    expect(totals.boot).toEqual(NONE);
  });

  it("counts rejections under their reason (timeout, no-wait, cancelled) and not under grants, and grants under warm, booted and provisioned by their source", async () => {
    const { rig, usage } = await setup();
    for (const id of ["A", "B", "C", "D", "E", "F"]) rig.emit("lease.requested", requested(id));
    rig.at(T0 + 5_000);
    rig.emit("lease.rejected", rejected("A", "timeout"));
    rig.emit("lease.rejected", rejected("B", "no-wait"));
    rig.emit("lease.rejected", rejected("C", "cancelled"));
    rig.emit("lease.granted", granted("L-D", "D", { source: "warm" }));
    rig.emit("lease.granted", granted("L-E", "E", { source: "booted" }));
    rig.emit("lease.granted", granted("L-F", "F", { source: "provisioned" }));

    const { totals } = await usage(T0, T0 + HOUR);

    expect(totals.requests).toBe(6);
    expect(totals.rejected).toEqual({
      byReason: { cancelled: 1, "no-wait": 1, timeout: 1 },
      total: 3,
    });
    expect(totals.granted).toBe(3);
    expect(totals.bySource).toMatchObject({ booted: 1, provisioned: 1, warm: 1 });
  });

  it("on a worker counts a probe it granted under requests and granted, and a probe it declined or still holds open under probes but not requests (a declined one under declined too), so requests are granted plus rejected plus still waiting in the totals, per platform, per worker and per requester, with no wait or turnaround sample for a probe and a declined probe under declined, not rejected", async () => {
    const { rig, usage } = await setup();
    const tokA = "gw:gw-1:tok_a";
    const tokB = "gw:gw-1:tok_b";
    const android = { model: "Pixel 9", platform: "android" as const };
    rig.emit("lease.requested", requested("Q1"));
    rig.emit("lease.requested", requested("Q2", { waitPolicy: "no-wait" }));
    rig.emit("lease.requested", requested("Q3", { requestSpec: android }));
    rig.emit("lease.requested", requested("P1", { fleetRequestId: "F1", requester: tokA }));
    rig.emit("lease.requested", requested("P2", { fleetRequestId: "F2", requester: tokB }));
    rig.emit(
      "lease.requested",
      requested("P3", { fleetRequestId: "F3", requester: tokA, requestSpec: android }),
    );
    rig.emit(
      "lease.requested",
      requested("P4", { fleetRequestId: "F4", requester: tokB, requestSpec: android }),
    );
    rig.emit("lease.requested", requested("P5", { fleetRequestId: "F5", requester: tokB }));
    rig.at(T0 + 100);
    rig.emit("lease.granted", granted("LQ", "Q1"));
    rig.at(T0 + 200);
    rig.emit("lease.rejected", rejected("Q2", "no-wait"));
    rig.at(T0 + 300);
    rig.emit("lease.granted", granted("LP", "P1", { requester: tokA, source: "booted" }));
    rig.at(T0 + 400);
    rig.emit(
      "lease.granted",
      granted("LP3", "P3", { platform: "android", requester: tokA, source: "booted" }),
    );
    rig.at(T0 + 600);
    rig.emit(
      "lease.declined",
      eventPayload("lease.declined", {
        fleetRequestId: "F2",
        reason: "no-wait",
        requestId: "P2",
        requestSpec: { platform: "ios" },
        requester: tokB,
      }),
    );
    rig.at(T0 + 700);
    rig.emit("lease.released", released("LQ"));
    rig.at(T0 + 1_300);
    rig.emit("lease.released", released("LP", tokA));
    rig.at(T0 + HOUR + 500);
    rig.emit("lease.granted", granted("LP5", "P5", { requester: tokB, source: "booted" }));

    const answer = await usage(T0, T0 + HOUR);

    // why: Q1, P1 and P3 granted, Q2 rejected, P2 declined; Q3 (local) and P4 (probe) still waiting, P5 granted after the window's end.
    expect(answer.totals).toMatchObject({
      bySource: { booted: 2, warm: 1 },
      declined: 1,
      granted: 3,
      probes: 5,
      rejected: { byReason: { "no-wait": 1 }, total: 1 },
      requests: 5,
    });
    expect(answer.platforms.ios).toMatchObject({
      granted: 2,
      rejected: { total: 1 },
      requests: 3,
    });
    expect(answer.platforms.android).toMatchObject({
      granted: 1,
      rejected: { total: 0 },
      requests: 2,
    });
    expect(answer.workers).toHaveLength(1);
    expect(answer.workers[0]).toMatchObject({
      granted: 3,
      probes: 5,
      rejected: { total: 1 },
      requests: 5,
    });
    expect(answer.totals.wait).toEqual({ count: 2, max: 200, p50: 100, p95: 200 });
    expect(answer.totals.turnaround).toEqual({ count: 1, max: 700, p50: 700, p95: 700 });
    expect(answer.requesters).toEqual([
      { granted: 1, heldTotalMs: 600, id: "alice", rejected: 1, requests: 3 },
      { granted: 2, heldTotalMs: 1_000, id: tokA, rejected: 0, requests: 2 },
    ]);
  });

  it("lists requesters by request count then id, with the token label of a known token, and none when the daemon has no token store", async () => {
    const labels = new Map([["tok_b", "ci-bot"]]);
    const labelled = await setup({ deps: { tokenLabels: async () => labels } });
    const unlabelled = await setup();
    for (const { rig } of [labelled, unlabelled]) {
      for (const [id, requester] of [
        ["R1", "tok_c"],
        ["R2", "tok_c"],
        ["R3", "tok_b"],
        ["R4", "tok_a"],
        ["R5", "tok_z"],
        ["R6", "tok_z"],
        ["R7", "tok_z"],
      ] as const) {
        rig.emit("lease.requested", requested(id, { requester }));
      }
    }

    const withLabels = await labelled.usage(T0, T0 + HOUR);
    const without = await unlabelled.usage(T0, T0 + HOUR);

    expect(withLabels.requesters.map((entry) => entry.id)).toEqual([
      "tok_z",
      "tok_c",
      "tok_a",
      "tok_b",
    ]);
    expect(withLabels.requesters.map((entry) => entry.label)).toEqual([
      undefined,
      undefined,
      undefined,
      "ci-bot",
    ]);
    expect(without.requesters.map((entry) => entry.label)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(without.requesters.every((entry) => !("label" in entry))).toBe(true);
  });

  it("answers the same figures after the prune has removed every event of the window, from the rows alone", async () => {
    const first = await setup();
    first.rig.emit("lease.requested", requested("R1"));
    first.rig.at(T0 + 400);
    first.rig.emit("lease.granted", granted("L1", "R1"));
    first.rig.at(T0 + 1_900);
    first.rig.emit("lease.released", released("L1"));
    const before = await first.usage(T0, T0 + HOUR);
    await first.rig.close();
    rigs.splice(rigs.indexOf(first.rig), 1);
    expect(await readHistoryEvents(first.rig.directory)).not.toEqual([]);

    const later = await setup({ at: T0 + 8 * DAY, directory: first.rig.directory });

    expect(await readHistoryEvents(first.rig.directory)).toEqual([]);
    expect(await later.usage(T0, T0 + HOUR)).toEqual(before);
    expect(before.totals.requests).toBe(1);
  });
});

describe("usage reader: scopes", () => {
  it("splits figures by platform and by worker: on a worker an iOS and an Android request land in their platform entries; on a gateway the platform entries read the * rows of that platform and two workers' devices land in their worker entries", async () => {
    const worker = await setup({ deps: { workers: () => [{ id: "w-self" }] } });
    worker.rig.emit("lease.requested", requested("I1"));
    worker.rig.emit(
      "lease.requested",
      requested("A1", { requestSpec: { model: "Pixel 9", platform: "android" } }),
    );
    worker.rig.emit(
      "lease.requested",
      requested("A2", { requestSpec: { model: "Pixel 9", platform: "android" } }),
    );
    const gateway = await setup({
      deps: { workers: () => [{ id: "w1" }, { id: "w2" }] },
      fleet: true,
    });
    gateway.rig.relay("w1", "capacity.changed", capacity({ global: [1, 0, 8], ios: [1, 0, 4] }));
    gateway.rig.relay("w2", "capacity.changed", capacity({ global: [2, 0, 8], ios: [2, 0, 4] }));

    const single = await worker.usage(T0, T0 + HOUR);
    const fleet = await gateway.usage(T0, T0 + HOUR);

    expect(single.platforms.ios.requests).toBe(1);
    expect(single.platforms.android.requests).toBe(2);
    expect(single.totals.requests).toBe(3);
    expect(single.workers.map((entry) => [entry.id, entry.requests])).toEqual([["w-self", 3]]);
    expect(fleet.platforms.ios.utilisation.slots).toMatchObject({ max: 8, peak: 3 });
    expect(fleet.platforms.android.utilisation.slots.peak).toBe(0);
    const byWorker = Object.fromEntries(
      fleet.workers.map((entry) => [entry.id, entry.utilisation.slots.peak]),
    );
    expect(byWorker).toEqual({ w1: 1, w2: 2 });
  });

  it("the worker answers one worker entry, itself, with its instance id, its label or none, and the slots it used as the totals have them", async () => {
    const labelled = await setup({
      deps: { workers: () => [{ id: "instance-1", label: "lab-a" }] },
    });
    const plain = await setup({ deps: { workers: () => [{ id: "instance-1" }] } });
    labelled.rig.emit("lease.requested", requested("R1"));
    labelled.rig.emit("capacity.changed", capacity({ global: [2, 0, 8] }));
    plain.rig.emit("lease.requested", requested("R1"));

    const named = await labelled.usage(T0, T0 + HOUR);
    const anonymous = await plain.usage(T0, T0 + HOUR);

    expect(named.workers.map((entry) => [entry.id, entry.label, entry.requests])).toEqual([
      ["instance-1", "lab-a", 1],
    ]);
    expect(named.totals.utilisation.slots.peak).toBe(2);
    expect(named.workers[0]?.utilisation).toEqual(named.totals.utilisation);
    expect(anonymous.workers).toHaveLength(1);
    expect(anonymous.workers[0]).toMatchObject({ id: "instance-1", requests: 1 });
    expect(anonymous.workers[0]).not.toHaveProperty("label");
  });
});

describe("usage reader: coverage", () => {
  it("sets coversFrom to the oldest row and partial true when that row is inside the window, partial false when it is before from, and covers any window with no rows", async () => {
    const { rig, usage } = await setup();
    rig.emit("lease.requested", requested("R1"));
    const empty = await setup({ at: T0 + 3 * DAY });

    const inside = await usage(T0 - HOUR, T0 + HOUR);
    const before = await usage(T0 + 10 * MIN, T0 + HOUR);
    const none = await empty.usage(T0, T0 + HOUR);

    expect(inside).toMatchObject({ coversFrom: T0, partial: true });
    expect(before).toMatchObject({ coversFrom: T0 + 10 * MIN, partial: false });
    expect(none).toMatchObject({ coversFrom: T0, partial: false });
  });
});

describe("usage reader: the ledger", () => {
  async function ledgerSetup(options: Parameters<typeof setup>[0] = {}) {
    const made = await setup(options);
    const ledger = async (from: number, to: number) => {
      const result = await made.reader.get({ from, includeLedger: true, to });
      if (result.kind !== "figures") throw new Error(`expected figures, got ${result.kind}`);
      return result.usage;
    };
    return { ...made, ledger };
  }

  it("usage.get with includeLedger lists one entry per request in the window, by requestedAt then requestId, with the timestamps and waitMs, heldMs and turnaroundMs of a granted and released request", async () => {
    const { ledger, rig } = await ledgerSetup();
    rig.emit("lease.requested", requested("B"));
    rig.emit("lease.requested", requested("A"));
    rig.at(T0 + 400);
    rig.emit("lease.granted", granted("LB", "B"));
    rig.at(T0 + 1_900);
    rig.emit("lease.released", released("LB"));
    rig.at(T0 + 5_000);
    rig.emit("lease.requested", requested("0-LAST"));

    const { requests } = await ledger(T0, T0 + HOUR);

    expect(requests?.map((entry) => entry.requestId)).toEqual(["A", "B", "0-LAST"]);
    expect(requests?.find((entry) => entry.requestId === "B")).toMatchObject({
      endReason: "explicit",
      endedAt: T0 + 1_900,
      grantedAt: T0 + 400,
      heldMs: 1_500,
      outcome: "granted",
      platform: "ios",
      probe: false,
      requestedAt: T0,
      requester: "alice",
      source: "warm",
      turnaroundMs: 1_900,
      waitMs: 400,
    });
  });
});
