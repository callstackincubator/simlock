import { describe, expect, it } from "vitest";

import { createFleetRollout } from "./fleet-rollout.js";
import { buildFleet, connectWorker } from "./test-fleet.js";
import { leaseFixture, ScriptedWorkerClient } from "./test-support.js";

const GATEWAY_VERSION = "0.12.0";

function rolloutOver(fleet: ReturnType<typeof buildFleet>, maxUnavailable = 1) {
  return createFleetRollout({
    clock: fleet.clock,
    directory: fleet.directory,
    maxUnavailable,
    version: GATEWAY_VERSION,
    workers: fleet.workers,
  });
}

function addWorker(
  fleet: ReturnType<typeof buildFleet>,
  workerId: string,
  version: string,
  leaseCount = 0,
): ScriptedWorkerClient {
  const client = new ScriptedWorkerClient();
  fleet.directory.add(workerId, client);
  connectWorker(fleet.workers, workerId, {
    leases: Array.from({ length: leaseCount }, (_, index) =>
      leaseFixture(`${workerId}-lease-${index}`, `dev-${index}`),
    ),
  });
  fleet.workers.refresh(workerId, { version });
  return client;
}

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

describe("the fleet rollout's catch-up", () => {
  it("updates an incompatible worker behind the gateway at once, once, unless it is drained", async () => {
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
    const rollout = rolloutOver(fleet);

    await rollout.tick();
    await rollout.tick();

    expect(clients.get("wrk_a")?.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
    expect(clients.get("wrk_b")?.updateInputs).toEqual([]);
  });
});
