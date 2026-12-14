import { describe, expect, it } from "vitest";
import { SimlockError } from "../contract/errors/index.js";
import {
  deviceFixture,
  grantFixture,
  noCapacityError,
  physicalDeviceFixture,
  type RequestLeaseOutcome,
  ScriptedWorkerClient,
  statusFixture,
} from "./test-support.js";
import { buildFleet, connectWorker, REQUEST, requestOptions, tick } from "./test-fleet.js";

function reporting(boots: number) {
  const capacity = statusFixture().capacity;
  return { ...capacity, global: { ...capacity.global, reserved: boots } };
}

describe("FleetLeaseCoordinator spreads requests that arrive together", () => {
  it("sends each virtual request to the worker with the fewest requests still unanswered", async () => {
    const rows: readonly {
      readonly name: string;
      readonly reported: Readonly<Record<string, number>>;
      readonly requests: number;
      /** why: a worker's view is read again after this many requests were placed. */
      readonly readAgain?: {
        readonly after: number;
        readonly worker: string;
        readonly boots: number;
      };
      readonly placed: readonly string[];
    }[] = [
      {
        name: "two equal workers",
        placed: ["wrk_a", "wrk_b", "wrk_a", "wrk_b"],
        reported: { wrk_a: 0, wrk_b: 0 },
        requests: 4,
      },
      {
        name: "two equal workers that each report 1 boot",
        placed: ["wrk_a", "wrk_b", "wrk_a", "wrk_b", "wrk_a", "wrk_b"],
        reported: { wrk_a: 1, wrk_b: 1 },
        requests: 6,
      },
      {
        name: "two equal workers that each report 2 boots",
        placed: ["wrk_a", "wrk_b", "wrk_a", "wrk_b", "wrk_a", "wrk_b"],
        reported: { wrk_a: 2, wrk_b: 2 },
        requests: 6,
      },
      {
        name: "a worker that reports 2 boots beside an idle one",
        placed: ["wrk_b", "wrk_b", "wrk_a"],
        reported: { wrk_a: 2, wrk_b: 0 },
        requests: 3,
      },
      {
        name: "the gateway sent 2 and the worker reports the same 2, beside one that reports 3",
        placed: ["wrk_a", "wrk_a", "wrk_a"],
        readAgain: { after: 2, boots: 2, worker: "wrk_a" },
        reported: { wrk_a: 0, wrk_b: 3 },
        requests: 3,
      },
    ];

    for (const row of rows) {
      const { coordinator, directory, workers } = buildFleet();
      const clients = new Map<string, ScriptedWorkerClient>();
      for (const [id, boots] of Object.entries(row.reported)) {
        const client = new ScriptedWorkerClient();
        client.requestLeaseDefault = { kind: "hang" };
        clients.set(id, client);
        directory.add(id, client);
        connectWorker(workers, id, { capacity: reporting(boots) });
      }

      const placed: (string | undefined)[] = [];
      for (let index = 0; index < row.requests; index += 1) {
        const requester = `agent-${index}`;
        void coordinator.request(
          REQUEST,
          requestOptions({ ownerId: requester, requesterId: requester }),
        );
        await tick();
        placed.push(
          [...clients].find(([, client]) =>
            client.calls.some((call) => call.includes(requester)),
          )?.[0],
        );
        if (row.readAgain?.after === index + 1) {
          connectWorker(workers, row.readAgain.worker, {
            capacity: reporting(row.readAgain.boots),
            refreshOnly: true,
          });
        }
      }

      expect(placed, row.name).toEqual(row.placed);
    }
  });
});

describe("FleetLeaseCoordinator stops counting a request the moment it is answered or given up", () => {
  const grant = { grant: grantFixture(), kind: "grant" } as const;
  const refused = (code: "NO_CAPACITY" | "RUNTIME_MISSING" | "PROVISION_FAILED") => ({
    error:
      code === "NO_CAPACITY" ? noCapacityError() : new SimlockError(code, "domain", "refused", {}),
    kind: "error" as const,
  });

  it("sends the next request to a worker that would win at 0 once the last one ended, however it ended", async () => {
    const rows: readonly {
      readonly name: string;
      readonly onB: readonly RequestLeaseOutcome[];
      readonly onA?: readonly RequestLeaseOutcome[];
      readonly noWait?: boolean;
      /** why: the queued request is asked again only when a view changes. */
      readonly viewChanges?: boolean;
      readonly timesOut?: boolean;
    }[] = [
      { name: "a grant", onB: [grant] },
      {
        name: "NO_CAPACITY before progress, noWait",
        noWait: true,
        onA: [grant],
        onB: [refused("NO_CAPACITY")],
      },
      {
        name: "NO_CAPACITY before progress, queued",
        onA: [grant],
        onB: [refused("NO_CAPACITY")],
        viewChanges: true,
      },
      { name: "RUNTIME_MISSING before progress", onA: [grant], onB: [refused("RUNTIME_MISSING")] },
      {
        name: "PROVISION_FAILED after progress",
        onB: [{ ...refused("PROVISION_FAILED"), progress: [{ etaMs: 1, stage: "provisioning" }] }],
      },
      {
        name: "a dispatch that reaches leaseRequestTimeoutMs",
        onB: [{ kind: "hang" }],
        timesOut: true,
      },
    ];

    for (const row of rows) {
      const { clock, coordinator, directory, workers } = buildFleet({
        leaseRequestTimeoutMs: 5_000,
      });
      const clients = new Map<string, ScriptedWorkerClient>();
      for (const [id, boots, outcomes] of [
        ["wrk_a", 1, row.onA ?? []],
        ["wrk_b", 0, row.onB],
      ] as const) {
        const client = new ScriptedWorkerClient();
        client.requestLeaseDefault = { kind: "hang" };
        client.requestLeaseQueue.push(...outcomes);
        clients.set(id, client);
        directory.add(id, client);
        connectWorker(workers, id, { capacity: reporting(boots) });
      }

      void coordinator
        .request(
          REQUEST,
          requestOptions({
            noWait: row.noWait === true,
            ownerId: "agent-0",
            requesterId: "agent-0",
          }),
        )
        .catch(() => undefined);
      await tick();
      if (row.timesOut === true) clock.advance(5_000);
      if (row.viewChanges === true) {
        const capacity = reporting(1);
        connectWorker(workers, "wrk_a", {
          capacity: { ...capacity, global: { ...capacity.global, maxRunning: 5 } },
          refreshOnly: true,
        });
      }
      await tick();
      void coordinator
        .request(REQUEST, requestOptions({ ownerId: "agent-1", requesterId: "agent-1" }))
        .catch(() => undefined);
      await tick();

      const second = [...clients].find(([, client]) =>
        client.calls.some((call) => call.includes("agent-1")),
      )?.[0];
      expect(second, row.name).toBe("wrk_b");
    }
  });

  it("keeps counting the other request open on a worker when one of two ends", async () => {
    const { coordinator, directory, workers } = buildFleet();
    const a = new ScriptedWorkerClient();
    a.requestLeaseQueue.push({ kind: "hang" }, grant);
    a.requestLeaseDefault = { kind: "hang" };
    const b = new ScriptedWorkerClient();
    b.requestLeaseDefault = { kind: "hang" };
    directory.add("wrk_a", a);
    directory.add("wrk_b", b);
    connectWorker(workers, "wrk_a", { capacity: reporting(0) });
    connectWorker(workers, "wrk_b", { capacity: reporting(2) });

    for (const requester of ["agent-0", "agent-1"]) {
      void coordinator
        .request(REQUEST, requestOptions({ ownerId: requester, requesterId: requester }))
        .catch(() => undefined);
      await tick();
    }
    expect(a.calls.filter((call) => call.startsWith("lease.request"))).toHaveLength(2);
    connectWorker(workers, "wrk_b", { capacity: reporting(0), refreshOnly: true });
    await tick();

    void coordinator
      .request(REQUEST, requestOptions({ ownerId: "agent-2", requesterId: "agent-2" }))
      .catch(() => undefined);
    await tick();

    expect(b.calls.some((call) => call.includes("agent-2"))).toBe(true);
    expect(a.calls.some((call) => call.includes("agent-2"))).toBe(false);
  });

  it("places a request queued behind the one that ends by the count without it", async () => {
    const { coordinator, directory, workers } = buildFleet();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const a = new ScriptedWorkerClient();
    a.requestLeaseQueue.push({ ...grant, beforeGrant: () => answered });
    a.requestLeaseDefault = { kind: "hang" };
    const b = new ScriptedWorkerClient();
    b.requestLeaseDefault = { kind: "hang" };
    directory.add("wrk_a", a);
    directory.add("wrk_b", b);
    const slots = (maxRunning: number) => {
      const capacity = reporting(0);
      return {
        ...capacity,
        global: { ...capacity.global, maxRunning },
        ios: { ...capacity.ios, maxRunning },
      };
    };
    connectWorker(workers, "wrk_a", { capacity: slots(0) });
    connectWorker(workers, "wrk_b", { capacity: slots(0) });

    for (const requester of ["agent-0", "agent-1", "agent-2", "agent-3"]) {
      void coordinator
        .request(REQUEST, requestOptions({ ownerId: requester, requesterId: requester }))
        .catch(() => undefined);
      await tick();
    }
    for (const id of ["wrk_a", "wrk_b"]) {
      connectWorker(workers, id, { capacity: slots(4), refreshOnly: true });
      await tick();
    }
    const placed = (client: ScriptedWorkerClient) =>
      client.calls.filter((call) => call.startsWith("lease.request")).map((call) => call.slice(-7));
    expect(placed(a)).toEqual(["agent-0", "agent-2"]);
    expect(placed(b)).toEqual(["agent-1"]);

    answer();
    await tick();

    expect(placed(a)).toEqual(["agent-0", "agent-2", "agent-3"]);
    expect(placed(b)).toEqual(["agent-1"]);
  });

  it("never counts a request sent to a worker with no live connection", async () => {
    const { coordinator, directory, workers } = buildFleet();
    const live = new ScriptedWorkerClient();
    live.requestLeaseDefault = { kind: "hang" };
    directory.add("wrk_a", live);
    connectWorker(workers, "wrk_a", { capacity: reporting(1) });
    connectWorker(workers, "wrk_b");

    void coordinator.request(REQUEST, requestOptions());
    await tick();
    const client = new ScriptedWorkerClient();
    client.requestLeaseDefault = { kind: "hang" };
    directory.add("wrk_b", client);
    connectWorker(workers, "wrk_b", { refreshOnly: true });
    await tick();

    expect(client.calls.filter((call) => call.startsWith("lease.request"))).toHaveLength(1);
    expect(live.calls.filter((call) => call.startsWith("lease.request"))).toEqual([]);
  });
});

describe("FleetLeaseCoordinator does not count a request that boots nothing", () => {
  it("leaves a worker's count alone for a request sent for its warm device or for a phone", async () => {
    const warm = { devices: [deviceFixture("dev_1", "ready")], request: REQUEST };
    const phone = {
      devices: [physicalDeviceFixture("dev_p", "ready", { model: "iPhone 17", osVersion: "26.0" })],
      request: { model: "iPhone 17", physical: true as const, platform: "ios" as const },
    };

    for (const first of [warm, phone]) {
      const { coordinator, directory, workers } = buildFleet();
      const clients = new Map<string, ScriptedWorkerClient>();
      for (const id of ["wrk_a", "wrk_b"]) {
        const client = new ScriptedWorkerClient();
        client.requestLeaseDefault = { kind: "hang" };
        clients.set(id, client);
        directory.add(id, client);
        connectWorker(workers, id, {
          devices: id === "wrk_a" ? first.devices : [],
          models: ["iPhone 16", "iPhone 17"],
        });
      }

      void coordinator.request(
        first.request,
        requestOptions({ ownerId: "agent-0", requesterId: "agent-0" }),
      );
      await tick();
      void coordinator.request(
        { ...REQUEST, model: "iPhone 16" },
        requestOptions({ ownerId: "agent-1", requesterId: "agent-1" }),
      );
      await tick();

      const calls = (id: string) =>
        clients.get(id)?.calls.filter((call) => call.startsWith("lease.request")) ?? [];
      expect(calls("wrk_a").map((call) => call.includes("agent-0"))).toEqual([true, false]);
      expect(calls("wrk_b")).toEqual([]);
    }
  });
});
