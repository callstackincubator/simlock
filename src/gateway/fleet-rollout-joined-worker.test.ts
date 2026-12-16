import { describe, expect, it } from "vitest";

import { buildFleet } from "./test-fleet.js";
import type { FleetStep } from "./fleet-rollout.js";
import { addWorker, memoryFile, rolloutOver } from "./test-fleet-rollout.js";

const INSTALL = "0123456789abcdef";

function hostOf(install: string | undefined) {
  return { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install };
}

function scenario(
  gateway: string,
  step: FleetStep,
  worker: { readonly version: string; readonly leases?: number } = { version: gateway },
) {
  const fleet = buildFleet();
  addWorker(fleet, "wrk_joined", worker.version, worker.leases ?? 0);
  fleet.workers.refresh("wrk_joined", { host: hostOf(INSTALL) });
  const launches: Array<{ to: string; withWorker: boolean | undefined }> = [];
  const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
    version: gateway,
    install: INSTALL,
    step: () => step,
    update: {
      ready: () => true,
      requireInstall: async () => {},
      start: async (to, options) => {
        launches.push({ to, withWorker: options?.withWorker });
        return new Promise<boolean>(() => {});
      },
    },
  });
  return { fleet, launches, rollout };
}

describe("a gateway and the worker of its install (ADR 0125 §10)", () => {
  it("holds the worker on its install until idle, then launches once for both, never counting that worker", async () => {
    const idle = scenario("0.11.0", { ok: true, to: "0.12.0" });
    await idle.rollout.tick();
    await idle.rollout.tick();
    expect(idle.launches, "idle worker").toEqual([{ to: "0.12.0", withWorker: true }]);

    const leased = scenario("0.11.0", { ok: true, to: "0.12.0" }, { version: "0.11.0", leases: 1 });
    await leased.rollout.tick();
    await leased.rollout.tick();
    expect(leased.launches, "leased worker").toEqual([]);
    expect(leased.fleet.workers.view("wrk_joined")?.held, "leased worker held").toBe(true);
    leased.fleet.workers.refresh("wrk_joined", { leases: [] });
    await leased.rollout.tick();
    expect(leased.launches, "lease ended").toEqual([{ to: "0.12.0", withWorker: true }]);

    const busy = scenario("0.11.0", { ok: true, to: "0.12.0" }, { version: "0.11.0", leases: 1 });
    await busy.rollout.tick();
    busy.fleet.clock.advance(30 * 60_000);
    await busy.rollout.tick();
    await busy.rollout.tick();
    expect(busy.launches, "leased for 30 minutes").toEqual([]);
    expect(busy.fleet.workers.view("wrk_joined")?.held ?? false, "hold released").toBe(false);
    expect(busy.rollout.status().lastSkip, "skipped busy").toMatchObject({
      reason: "busy",
      to: "0.12.0",
    });
  });
});
