import { describe, expect, it } from "vitest";

import { createFleetRollout } from "./fleet-rollout.js";
import { buildFleet, connectWorker } from "./test-fleet.js";
import { leaseFixture, ScriptedWorkerClient } from "./test-support.js";

const GATEWAY_VERSION = "0.12.0";

function rolloutOver(fleet: ReturnType<typeof buildFleet>) {
  return createFleetRollout({
    clock: fleet.clock,
    directory: fleet.directory,
    maxUnavailable: 1,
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
