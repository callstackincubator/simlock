import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { buildFleet } from "./test-fleet.js";
import type { FleetStep } from "./fleet-rollout.js";
import type { ScriptedWorkerClient } from "./test-support.js";
import { addWorker, memoryFile, rolloutOver } from "./test-fleet-rollout.js";

const INSTALL = "0123456789abcdef";

function hostOf(install: string | undefined) {
  return { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install };
}

async function scenario(
  gateway: string,
  step: FleetStep,
  worker: { readonly version: string; readonly leases?: number } = { version: gateway },
  others: ReadonlyArray<{ readonly version: string; readonly drained?: true }> = [],
  sharedInstall = false,
  window: string | undefined = undefined,
) {
  const fleet = buildFleet();
  const clients = new Map<string, ScriptedWorkerClient>();
  for (const [index, { version, drained }] of others.entries()) {
    const id = `wrk_${String.fromCharCode(97 + index)}`;
    clients.set(id, addWorker(fleet, id, version));
    if (drained === true) await fleet.workers.setDrained(id, true);
  }
  addWorker(fleet, "wrk_joined", worker.version, worker.leases ?? 0);
  fleet.workers.refresh("wrk_joined", { host: hostOf(INSTALL) });
  const controls = { step, queued: false, refuse: false, running: false };
  const launches: Array<{ to: string; withWorker: boolean | undefined }> = [];
  const rollout = rolloutOver(fleet, 1, memoryFile(), window, {
    version: gateway,
    install: INSTALL,
    step: () => controls.step,
    coordinator: {
      refuseQueuing: (refuse) => fleet.coordinator.refuseQueuing(refuse),
      waitingRequests: () => (controls.queued ? [{} as never] : []),
    },
    update: {
      ready: () => !controls.running,
      requireInstall: async (options) => {
        if (controls.refuse || (sharedInstall && options?.withWorker !== true)) {
          throw new SimlockError(
            "UPDATE_SHARED_INSTALL",
            "domain",
            "the worker runs from the same install",
            {},
          );
        }
      },
      start: async (to, options) => {
        launches.push({ to, withWorker: options?.withWorker });
        // why: production's `start` resolves once the updater is spawned, and the updater is busy until the daemon stops.
        controls.running = true;
        return true;
      },
    },
  });
  return { clients, controls, fleet, launches, rollout };
}

// why: a hold released can leave the view's flag unset or false; both mean not held.
const heldOf = (fleet: Awaited<ReturnType<typeof scenario>>["fleet"]): boolean =>
  fleet.workers.view("wrk_joined")?.held === true;

describe("a gateway and the worker of its install (ADR 0125 §10)", () => {
  it("holds the worker on its install until idle, then launches once for both, never counting that worker", async () => {
    const idle = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    await idle.rollout.tick();
    await idle.rollout.tick();
    expect(idle.launches, "idle worker").toEqual([{ to: "0.12.0", withWorker: true }]);
    expect(heldOf(idle.fleet), "held while the launch is pending").toBe(true);
    addWorker(idle.fleet, "wrk_late", "0.10.0");
    await idle.rollout.tick();
    expect(heldOf(idle.fleet), "a worker joining mid-launch keeps the hold").toBe(true);

    const closing = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      undefined,
      [],
      true,
      "00:00-01:00",
    );
    closing.fleet.clock.advance(59 * 60_000);
    await closing.rollout.tick();
    await closing.rollout.tick();
    expect(closing.launches, "launched inside the window").toEqual([
      { to: "0.12.0", withWorker: true },
    ]);
    closing.fleet.clock.advance(2 * 60_000);
    await closing.rollout.tick();
    expect(heldOf(closing.fleet), "a window closing mid-launch keeps the hold").toBe(true);

    const leased = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await leased.rollout.tick();
    await leased.rollout.tick();
    expect(leased.launches, "leased worker").toEqual([]);
    expect(heldOf(leased.fleet), "leased worker held").toBe(true);
    leased.fleet.workers.refresh("wrk_joined", { leases: [] });
    await leased.rollout.tick();
    expect(leased.launches, "lease ended").toEqual([{ to: "0.12.0", withWorker: true }]);

    const busy = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await busy.rollout.tick();
    busy.fleet.clock.advance(30 * 60_000 - 1);
    await busy.rollout.tick();
    expect(heldOf(busy.fleet), "held just before 30 minutes").toBe(true);
    busy.fleet.clock.advance(1);
    await busy.rollout.tick();
    await busy.rollout.tick();
    expect(busy.launches, "leased for 30 minutes").toEqual([]);
    expect(heldOf(busy.fleet), "hold released").toBe(false);
    expect(busy.rollout.status().lastSkip, "skipped busy").toMatchObject({
      reason: "busy",
      to: "0.12.0",
    });

    const queued = await scenario("0.11.0", { ok: true, to: "0.12.0" });
    queued.controls.queued = true;
    await queued.rollout.tick();
    expect(queued.rollout.status().lastSkip, "skipped for a waiting fleet request").toMatchObject({
      reason: "fleet-queue",
    });
    expect(queued.launches).toEqual([]);
    expect(heldOf(queued.fleet), "queue skip releases").toBe(false);

    const withdrawn = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await withdrawn.rollout.tick();
    expect(heldOf(withdrawn.fleet), "held while leased").toBe(true);
    withdrawn.controls.step = { ok: true, to: null };
    await withdrawn.rollout.tick();
    expect(heldOf(withdrawn.fleet), "no pick releases").toBe(false);

    const refused = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await refused.rollout.tick();
    expect(heldOf(refused.fleet), "held while leased").toBe(true);
    refused.controls.refuse = true;
    await refused.rollout.tick();
    expect(heldOf(refused.fleet), "a refused install releases").toBe(false);

    const rolling = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await rolling.rollout.tick();
    expect(heldOf(rolling.fleet), "held while leased").toBe(true);
    addWorker(rolling.fleet, "wrk_late", "0.10.0");
    await rolling.rollout.tick();
    expect(heldOf(rolling.fleet), "a tick that rolls releases").toBe(false);
    rolling.fleet.clock.advance(60 * 60_000);
    await rolling.rollout.tick();
    expect(heldOf(rolling.fleet), "still released later").toBe(false);

    const drained = await scenario(
      "0.11.0",
      { ok: true, to: "0.13.0", oldestWorker: "0.12.0" },
      { version: "0.11.0" },
      [{ version: "0.10.0", drained: true }],
    );
    await drained.rollout.tick();
    expect(drained.launches, "only drained workers beside it").toEqual([
      { to: "0.13.0", withWorker: true },
    ]);

    const canary = await scenario("0.12.0", { ok: true, to: "0.13.0" }, { version: "0.12.0" }, [
      { version: "0.11.0" },
    ]);
    await canary.rollout.tick();
    expect(canary.clients.get("wrk_a")?.calls, "a behind worker is the canary").toContain(
      "daemon.update",
    );
    expect(canary.launches, "the gateway waits for the canary").toEqual([]);

    const alone = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0" },
      [{ version: "0.11.0" }],
      true,
    );
    alone.fleet.workers.disconnected("wrk_joined");
    await alone.rollout.tick();
    expect(alone.launches, "no connected worker on its install").toEqual([]);
    expect(alone.rollout.status().lastSkip, "skipped shared-install").toMatchObject({
      reason: "shared-install",
      to: "0.12.0",
      message: "the worker runs from the same install",
    });
  });
});
