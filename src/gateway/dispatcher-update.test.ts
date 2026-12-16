import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import type { AutoUpdateStatus } from "../contract/index.js";
import type { FleetRollout } from "./fleet-rollout.js";
import { gatewayUpdateControl } from "./update-control.js";
import { addWorker, GATEWAY_VERSION, memoryFile, rolloutOver } from "./test-fleet-rollout.js";
import { harness, session } from "./test-dispatcher.js";

const AUTO: AutoUpdateStatus = {
  policy: "latest",
  window: null,
  minAgeMs: 259_200_000,
  managedBy: null,
  lastUpdate: null,
  lastSkip: null,
  paused: false,
  halted: null,
};

function rolloutHarness() {
  let rollout: FleetRollout | undefined;
  const fleet = harness({
    updateControl: (over) => {
      rollout = rolloutOver(over, 1, memoryFile());
      return gatewayUpdateControl({ autoUpdate: () => AUTO, rollout });
    },
  });
  return { fleet, tick: () => (rollout as FleetRollout).tick() };
}

// why: the update control is a part of the decomposed gateway module, driven through its dispatcher over the real rollout.
describe("update.status on a gateway", () => {
  it("lists each worker of a rollout under way as done, sent with when, skipped with why, next with its leases, or drained", async () => {
    const { fleet, tick } = rolloutHarness();
    addWorker(fleet, "wrk_a", GATEWAY_VERSION, 0, "mac-mini-1");
    const refusing = addWorker(fleet, "wrk_b", "0.11.0");
    refusing.updateFailWith = new SimlockError("UPDATE_UNSUPPORTED_INSTALL", "domain", "no", {});
    addWorker(fleet, "wrk_c", "0.11.0");
    addWorker(fleet, "wrk_d", "0.11.0", 1);
    addWorker(fleet, "wrk_e", "0.11.0");
    await fleet.workers.setDrained("wrk_e", true);
    await tick();
    fleet.clock.advance(10 * 60_000);
    await tick();
    await tick();
    const sentAt = fleet.clock.now();
    fleet.clock.advance(3 * 60_000);

    const answer = await fleet.dispatcher.dispatch("update.status", {}, session());

    expect(answer).toEqual({
      autoUpdate: AUTO,
      rollout: {
        to: GATEWAY_VERSION,
        step: "workers",
        halted: null,
        workers: [
          { workerId: "wrk_a", label: "mac-mini-1", version: GATEWAY_VERSION, state: "done" },
          {
            workerId: "wrk_b",
            version: "0.11.0",
            state: "skipped",
            skipReason: "unsupported-install",
          },
          {
            workerId: "wrk_c",
            version: "0.11.0",
            state: "sent",
            sentAt,
            heldAt: sentAt,
            leases: 0,
          },
          { workerId: "wrk_d", version: "0.11.0", state: "next", leases: 1 },
          { workerId: "wrk_e", version: "0.11.0", state: "drained" },
        ],
      },
    });
  });
});
