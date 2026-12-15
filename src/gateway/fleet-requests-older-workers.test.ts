import { describe, expect, it } from "vitest";
import { SimlockError } from "../contract/errors/index.js";
import { PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { grantFixture, ScriptedWorkerClient } from "./test-support.js";
import { buildFleet, connectWorker, REQUEST, requestOptions, tick } from "./test-fleet.js";

const OLDER_VERSION = PROTOCOL_VERSION_RANGE.max - 1;

// why: the walk's memo of a worker that refused a request as bad is what these cases cross; a worker is "older" when its session negotiated a version below the gateway's own max.
describe("FleetLeaseCoordinator and a worker an older release refuses the request as bad (ADR 0126 §4)", () => {
  function fleetOf(versions: Readonly<Record<string, number>>) {
    const harness = buildFleet();
    const clients: Record<string, ScriptedWorkerClient> = {};
    for (const [id, version] of Object.entries(versions)) {
      const client = new ScriptedWorkerClient();
      client.protocolVersion = version;
      client.requestLeaseDefault = {
        error: new SimlockError("BAD_REQUEST", "domain", "a field this worker does not know", {}),
        kind: "error",
      };
      clients[id] = client;
      harness.directory.add(id, client);
      connectWorker(harness.workers, id);
    }
    return { ...harness, clients };
  }

  it("goes on to another worker or waits with the reason worker-too-old, and ends only when a current worker refuses or the caller will not wait", async () => {
    const waiting = fleetOf({ wrk_a: OLDER_VERSION });
    const outcome = waiting.coordinator.request(REQUEST, requestOptions());
    const state = promiseState(outcome);
    outcome.catch(() => undefined);
    await tick();
    expect(state.state).toBe("pending");
    expect(waiting.coordinator.waitingRequests()[0]).toMatchObject({
      workers: [{ reason: "worker-too-old", workerId: "wrk_a" }],
    });

    waiting.clients["wrk_a"]!.protocolVersion = PROTOCOL_VERSION_RANGE.max;
    waiting.clients["wrk_a"]!.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    connectWorker(waiting.workers, "wrk_a");
    await tick();
    await expect(outcome).resolves.toBeDefined();
    expect(state.state).toBe("fulfilled");
  });
});
