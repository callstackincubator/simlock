import { describe, expect, it } from "vitest";
import { ScriptedWorkerClient, statusFixture } from "./test-support.js";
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
