import { describe, expect, it } from "vitest";
import { ScriptedWorkerClient } from "./test-support.js";
import { buildFleet, connectWorker, REQUEST, requestOptions, tick } from "./test-fleet.js";

function hangingFleet(ids: readonly string[]) {
  const fleet = buildFleet();
  const clients = new Map<string, ScriptedWorkerClient>();
  for (const id of ids) {
    const client = new ScriptedWorkerClient();
    client.requestLeaseDefault = { kind: "hang" };
    clients.set(id, client);
    fleet.directory.add(id, client);
    connectWorker(fleet.workers, id);
  }
  return { ...fleet, clients };
}

describe("FleetLeaseCoordinator spreads requests that arrive together", () => {
  it("sends each virtual request to the worker with the fewest requests still unanswered", async () => {
    const { clients, coordinator } = hangingFleet(["wrk_a", "wrk_b"]);

    const placed: (string | undefined)[] = [];
    for (let index = 0; index < 4; index += 1) {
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
    }

    expect(placed).toEqual(["wrk_a", "wrk_b", "wrk_a", "wrk_b"]);
  });
});
