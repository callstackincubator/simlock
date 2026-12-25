import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { buildFleet } from "./test-fleet.js";
import type { EventBus } from "../bus/index.js";
import type { FakeClock } from "../ports/clock/index.js";
import {
  countedVersions,
  startFleetRolloutTicks,
  type FleetRollout,
  type FleetStep,
} from "./fleet-rollout.js";
import type { WorkerRegistry } from "./worker-registry.js";
import { leaseFixture, ScriptedWorkerClient } from "./test-support.js";
import { addWorker, memoryFile, rolloutOver } from "./test-fleet-rollout.js";
import { NoopLogger } from "../ports/logging/index.js";

const INSTALL = "0123456789abcdef";

function hostOf(install: string | undefined) {
  return { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install };
}

// why: the tick loop is the code under test; a bound that disposes it turns an endless run of microtasks into a failed count, not a hung run.
const MAX_TICKS = 3;
async function ticksRunBy(
  fleet: {
    readonly clock: FakeClock;
    readonly eventBus: EventBus;
    readonly workers: WorkerRegistry;
  },
  rollout: FleetRollout,
  change: () => void,
): Promise<number> {
  let ticks = 0;
  const loop = startFleetRolloutTicks({
    clock: fleet.clock,
    eventBus: fleet.eventBus,
    logger: new NoopLogger(),
    workers: fleet.workers,
    rollout: {
      tick: async () => {
        ticks += 1;
        if (ticks > 10 * MAX_TICKS) loop.dispose();
        await rollout.tick();
      },
    },
  });
  change();
  await new Promise<void>((resolve) => setImmediate(resolve));
  loop.dispose();
  return ticks;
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
  const joined = addWorker(fleet, "wrk_joined", worker.version, worker.leases ?? 0);
  fleet.workers.refresh("wrk_joined", { host: hostOf(INSTALL) });
  const controls = {
    step,
    queued: false,
    refuse: false,
    running: false,
    onInstall: undefined as (() => void) | undefined,
    beforeStart: undefined as (() => void | Promise<void>) | undefined,
  };
  const launches: Array<{ to: string; withWorker: boolean | undefined }> = [];
  const rollout = rolloutOver(fleet, 1, memoryFile(), window, {
    version: gateway,
    install: INSTALL,
    step: () => controls.step,
    coordinator: {
      refuseQueuing: (refuse) => fleet.coordinator.refuseQueuing(refuse),
      worksOn: (id) => fleet.coordinator.worksOn(id),
      waitingRequests: () => (controls.queued ? [{} as never] : []),
    },
    update: {
      ready: () => !controls.running,
      requireInstall: async (_to, options) => {
        controls.onInstall?.();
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
        // why: the coordinator reads `canStart` after its own awaits (the install check, the pending write), which the clock passing the window's end stands for here.
        await controls.beforeStart?.();
        if (options?.canStart?.() === false) return "cancelled";
        launches.push({ to, withWorker: options?.withWorker });
        // why: production's `start` resolves once the updater is spawned, and the updater is busy until the daemon stops.
        controls.running = true;
        return true;
      },
    },
  });
  return { clients, controls, fleet, joined, launches, rollout };
}

// why: a hold released can leave the view's flag unset or false; both mean not held.
const heldOf = (fleet: Awaited<ReturnType<typeof scenario>>["fleet"]): boolean =>
  fleet.workers.view("wrk_joined")?.held === true;

// why: an ordering the surface cannot force: the install of a worker arrives in a view change after the rollout sent it an update, and the tick loop runs on that change.
describe("a gateway and the worker of its install (ADR 0125 §10)", () => {
  it("does not take a worker with a lease request waiting on it for an idle one", async () => {
    const asked = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    asked.fleet.workers.refresh("wrk_joined", {
      waiting: [
        {
          id: "req_1",
          requesterId: "local-agent",
          spec: { platform: "ios", model: "iPhone 17" },
          createdAt: 1,
          stage: "starting",
        },
      ],
    });
    await asked.rollout.tick();
    expect(asked.launches).toEqual([]);
    expect(asked.joined.holds, "the worker is not asked before it is idle").toEqual([]);
    asked.fleet.workers.refresh("wrk_joined", { waiting: [] });
    await asked.rollout.tick();
    expect(asked.launches).toEqual([{ to: "0.12.0", withWorker: true }]);
  });

  it("does not update itself while two workers report its install, and says why, until one is gone", async () => {
    const two = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [
      { version: "0.11.0" },
    ]);
    two.fleet.workers.refresh("wrk_a", { host: hostOf(INSTALL) });
    await two.rollout.tick();
    expect(two.launches).toEqual([]);
    expect(heldOf(two.fleet)).toBe(false);
    expect(two.rollout.status().lastSkip).toMatchObject({
      to: "0.12.0",
      reason: "shared-install",
      message: expect.stringContaining("wrk_a and wrk_joined"),
    });

    two.fleet.workers.disconnected("wrk_a");
    await two.rollout.tick();
    expect(two.launches).toEqual([{ to: "0.12.0", withWorker: true }]);
  });

  it("does not take a starting worker, which has reported no leases, for an idle one", async () => {
    const starting = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    starting.fleet.workers.refresh("wrk_joined", { health: "starting", host: hostOf(INSTALL) });
    await starting.rollout.tick();
    await starting.rollout.tick();
    expect(starting.launches, "no lease snapshot yet").toEqual([]);
    starting.fleet.workers.refresh("wrk_joined", {
      health: "running",
      host: hostOf(INSTALL),
      leases: [],
    });
    await starting.rollout.tick();
    expect(starting.launches, "known empty").toEqual([{ to: "0.12.0", withWorker: true }]);
  });

  it("reads the worker's leases again after the install check, so a lease granted meanwhile keeps the update waiting", async () => {
    const meanwhile = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    meanwhile.controls.onInstall = () =>
      meanwhile.fleet.workers.refresh("wrk_joined", {
        leases: [leaseFixture("granted-meanwhile", "dev-0")],
      });
    await meanwhile.rollout.tick();
    await meanwhile.rollout.tick();
    expect(meanwhile.launches).toEqual([]);
  });

  it("launches only once the worker itself takes no new lease, so an agent on its machine that asked first keeps the update waiting", async () => {
    const local = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    local.joined.holdsWhenAsked = false;
    await local.rollout.tick();
    await local.rollout.tick();
    expect(local.launches, "the worker says it is not idle").toEqual([]);
    expect(heldOf(local.fleet), "still waited for").toBe(true);

    local.joined.holdsWhenAsked = true;
    await local.rollout.tick();
    expect(local.launches).toEqual([{ to: "0.12.0", withWorker: true }]);
    expect(local.joined.holds.at(-1), "kept while the updater runs").toBe(true);

    local.controls.running = false;
    await local.rollout.tick();
    expect(local.joined.holds.includes(false), "given back once the update failed").toBe(true);

    const never = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    never.joined.holdsWhenAsked = false;
    await never.rollout.tick();
    never.fleet.clock.advance(30 * 60_000);
    await never.rollout.tick();
    await never.rollout.tick();
    expect(never.rollout.status().lastSkip, "busy for 30 minutes").toMatchObject({
      reason: "busy",
    });
    expect(heldOf(never.fleet)).toBe(false);

    const silent = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    silent.joined.hangingCalls.add("update.hold");
    const ticked = silent.rollout.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    silent.fleet.clock.advance(10_000);
    await ticked;
    expect(silent.launches, "a worker that does not answer").toEqual([]);
    expect(silent.joined.holds, "the late hold is given back").toEqual([true, false]);
  });

  it("asks a worker that reconnects while the updater installs to take no new lease again, and until it does", async () => {
    const { fleet, joined, controls, launches, rollout } = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      undefined,
      [],
      true,
    );
    await rollout.tick();
    expect(launches).toHaveLength(1);
    await rollout.tick();
    expect(joined.holds, "one connection is asked once").toEqual([true]);

    fleet.workers.disconnected("wrk_joined");
    const again = new ScriptedWorkerClient();
    again.holdsWhenAsked = false;
    fleet.directory.add("wrk_joined", again);
    fleet.workers.connected("wrk_joined", undefined, "0.11.0");
    await rollout.tick();
    again.holdsWhenAsked = true;
    await rollout.tick();
    await rollout.tick();
    expect(again.holds, "refused, given back, taken, and asked no more").toEqual([
      true,
      false,
      true,
    ]);

    controls.running = false;
    await rollout.tick();
    expect(again.holds.at(-1), "given back once the update failed").toBe(false);
  });

  it("cancels a start whose window closed during its install check, and releases the hold; S1's now keeps it open", async () => {
    const closed = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      undefined,
      [],
      true,
      "00:00-01:00",
    );
    closed.fleet.clock.advance(59 * 60_000);
    closed.controls.beforeStart = () => closed.fleet.clock.advance(2 * 60_000);
    await closed.rollout.tick();
    await closed.rollout.tick();
    expect(closed.launches, "window closed before the launch").toEqual([]);
    expect(heldOf(closed.fleet), "the hold is released").toBe(false);
    expect(closed.joined.holds.at(-1), "on the worker too").toBe(false);

    const asked = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      undefined,
      [],
      true,
      "00:00-01:00",
    );
    asked.fleet.clock.advance(59 * 60_000);
    await asked.rollout.now();
    asked.controls.beforeStart = () => asked.fleet.clock.advance(2 * 60_000);
    await asked.rollout.tick();
    await asked.rollout.tick();
    expect(asked.launches, "now keeps the window open").toEqual([
      { to: "0.12.0", withWorker: true },
    ]);
  });

  it("cancels a start a pause or an expired now overtook during its install check, and holds the worker again for neither", async () => {
    const paused = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    paused.controls.beforeStart = () => paused.rollout.pause();
    await paused.rollout.tick();
    await paused.rollout.tick();
    expect(paused.launches, "paused during the check").toEqual([]);
    expect(heldOf(paused.fleet), "the hold is released and not taken again").toBe(false);

    const expired = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      undefined,
      [],
      true,
      "00:00-01:00",
    );
    expired.fleet.clock.advance(5 * 60 * 60_000);
    await expired.rollout.now();
    expired.controls.beforeStart = () => expired.fleet.clock.advance(25 * 60 * 60_000);
    await expired.rollout.tick();
    await expired.rollout.tick();
    expect(expired.launches, "the day asked for has passed").toEqual([]);
    expect(heldOf(expired.fleet), "the hold is released").toBe(false);
  });

  it("refuses a joined worker no worker of this home stands behind, with the skip shared-install and no hold", async () => {
    const elsewhere = await scenario("0.11.0", { ok: true, to: "0.12.0" });
    elsewhere.controls.refuse = true;
    const ticks = await ticksRunBy(elsewhere.fleet, elsewhere.rollout, () =>
      elsewhere.fleet.workers.refresh("wrk_joined", { version: "0.11.0" }),
    );
    expect(ticks).toBeLessThanOrEqual(MAX_TICKS);
    expect(elsewhere.launches).toEqual([]);
    expect(heldOf(elsewhere.fleet), "refused before the hold").toBe(false);
    expect(elsewhere.rollout.status().lastSkip?.reason).toBe("shared-install");
  });

  it("runs a bounded number of ticks for one view change while the joined worker is starting", async () => {
    const starting = await scenario("0.11.0", { ok: true, to: "0.12.0" }, undefined, [], true);
    starting.fleet.workers.refresh("wrk_joined", { health: "starting", host: hostOf(INSTALL) });
    const startingTicks = await ticksRunBy(starting.fleet, starting.rollout, () =>
      starting.fleet.workers.refresh("wrk_joined", { health: "starting", host: hostOf(INSTALL) }),
    );
    expect(startingTicks).toBeLessThanOrEqual(MAX_TICKS);
    expect(starting.launches).toEqual([]);

    const leased = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
      [],
      true,
    );
    const leasedTicks = await ticksRunBy(leased.fleet, leased.rollout, () =>
      leased.fleet.workers.refresh("wrk_joined", { version: "0.11.0" }),
    );
    expect(leasedTicks).toBeLessThanOrEqual(MAX_TICKS);
    expect(leased.launches).toEqual([]);
  });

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

describe("a worker sent an update before its view named the gateway's install", () => {
  it("is let go of the rollout's lists at once, so its view change runs a bounded number of ticks and the rollout neither stalls nor halts for it", async () => {
    const fleet = buildFleet();
    const client = addWorker(fleet, "wrk_late", "0.11.0");
    const launches: Array<boolean | undefined> = [];
    let running = false;
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      install: INSTALL,
      step: () => ({ ok: true, to: "0.13.0" }),
      update: {
        ready: () => !running,
        requireInstall: async () => {},
        start: async (_to, options) => {
          launches.push(options?.withWorker);
          running = true;
          return true;
        },
      },
    });
    await rollout.tick();
    expect(client.calls, "counted and rolled while its install was unknown").toContain(
      "daemon.update",
    );
    expect(rollout.status().sent.map((entry) => entry.workerId)).toEqual(["wrk_late"]);

    const ticks = await ticksRunBy(fleet, rollout, () =>
      fleet.workers.refresh("wrk_late", { host: hostOf(INSTALL) }),
    );

    expect(ticks, "ticks run by the one view change").toBeLessThanOrEqual(MAX_TICKS);
    expect(rollout.status().sent, "the joined worker is not watched").toEqual([]);
    expect(launches, "the gateway's update takes the worker with it").toEqual([true]);
    await rollout.tick();
    fleet.clock.advance(31 * 60_000);
    await rollout.tick();
    expect(rollout.status().halted, "no halt for a worker the gateway's updater stops").toBeNull();
  });
});

describe("the joined worker's hold and release in one tick", () => {
  it("run a bounded number of ticks for one view change while a fleet request waits and while the worker is leased", async () => {
    const waiting = await scenario("0.11.0", { ok: true, to: "0.12.0" }, { version: "0.11.0" });
    waiting.controls.queued = true;
    const waitingTicks = await ticksRunBy(waiting.fleet, waiting.rollout, () =>
      waiting.fleet.workers.refresh("wrk_joined", { leases: [] }),
    );
    expect(waitingTicks, "idle worker, a request waiting").toBeLessThanOrEqual(MAX_TICKS);

    const leased = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    const leasedTicks = await ticksRunBy(leased.fleet, leased.rollout, () =>
      leased.fleet.workers.refresh("wrk_joined", { version: "0.11.0" }),
    );
    expect(leasedTicks, "leased worker").toBeLessThanOrEqual(MAX_TICKS);

    const rolling = await scenario(
      "0.11.0",
      { ok: true, to: "0.12.0" },
      { version: "0.11.0", leases: 1 },
    );
    await rolling.rollout.tick();
    addWorker(rolling.fleet, "wrk_late", "0.10.0");
    const rollingTicks = await ticksRunBy(rolling.fleet, rolling.rollout, () =>
      rolling.fleet.workers.refresh("wrk_late", { version: "0.10.0" }),
    );
    expect(rollingTicks, "a tick that rolls while the joined worker was held").toBeLessThanOrEqual(
      MAX_TICKS,
    );
    expect(heldOf(rolling.fleet), "released for good").toBe(false);

    const refused = await scenario("0.12.0", { ok: true, to: "0.13.0" }, { version: "0.12.0" }, [
      { version: "0.11.0" },
    ]);
    const refusing = refused.clients.get("wrk_a");
    if (refusing === undefined) throw new Error("the scenario adds wrk_a");
    refusing.updateFailWith = new SimlockError("UPDATE_SHARED_INSTALL", "domain", "shared", {});
    const refusedTicks = await ticksRunBy(refused.fleet, refused.rollout, () =>
      refused.fleet.workers.refresh("wrk_a", { version: "0.11.0" }),
    );
    expect(refusedTicks, "a refused update with a joined worker beside it").toBeLessThanOrEqual(
      MAX_TICKS,
    );
  });
});

describe("a worker connected but not yet read", () => {
  // why: the order the surface cannot force: the uplink is open and the view says connected before the first status read, which is what carries the worker's install.
  async function unreadScenario() {
    const fleet = buildFleet();
    const client = new ScriptedWorkerClient();
    fleet.directory.add("wrk_new", client);
    fleet.workers.connected("wrk_new", undefined, "0.10.0");
    const launches: Array<boolean | undefined> = [];
    let running = false;
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      install: INSTALL,
      step: () => ({ ok: true, to: "0.13.0" }),
      update: {
        ready: () => !running,
        requireInstall: async () => {},
        start: async (_to, options) => {
          launches.push(options?.withWorker);
          running = true;
          return true;
        },
      },
    });
    return { client, fleet, launches, rollout };
  }

  it("is neither counted, held nor sent an update, and the gateway launches nothing, until its first status read", async () => {
    const { client, fleet, launches, rollout } = await unreadScenario();

    await rollout.tick();
    await rollout.tick();

    expect(client.calls, "no update sent").toEqual([]);
    expect(fleet.workers.view("wrk_new")?.held === true, "not held").toBe(false);
    expect(launches, "the gateway waits for the read").toEqual([]);
    expect(
      countedVersions(fleet.workers.views(), INSTALL),
      "not counted by the daily check",
    ).toEqual([]);

    fleet.workers.refresh("wrk_new", { health: "running", host: hostOf(INSTALL) });
    await rollout.tick();
    expect(launches, "read as the gateway's install, it is updated with the gateway").toEqual([
      true,
    ]);
    expect(client.calls, "and is sent nothing of its own").toEqual([]);
  });

  it("is named by a workers-behind skip once it stayed unread for 10 minutes, also across a reconnect, until it is read", async () => {
    const { fleet, launches, rollout } = await unreadScenario();
    const skips: unknown[] = [];
    fleet.eventBus.subscribe("daemon.update-skipped", (event) => skips.push(event.payload));
    await rollout.tick();
    fleet.clock.advance(5 * 60_000);
    fleet.workers.disconnected("wrk_new");
    fleet.workers.connected("wrk_new", undefined, "0.10.0");
    await rollout.tick();
    fleet.clock.advance(5 * 60_000 - 1);
    await rollout.tick();
    expect(rollout.status().lastSkip).toBeNull();

    fleet.clock.advance(1);
    await rollout.tick();
    await rollout.tick();
    expect(rollout.status().lastSkip).toMatchObject({
      to: "0.13.0",
      reason: "workers-behind",
      message: "worker wrk_new is connected, but its status could not be read for 10 minutes",
    });
    expect(skips).toHaveLength(1);
    expect(launches).toEqual([]);

    fleet.workers.refresh("wrk_new", { health: "running", host: hostOf(INSTALL) });
    expect(rollout.status().lastSkip).toBeNull();
    await rollout.tick();
    expect(launches).toEqual([true]);
  });

  it("is counted and sent an update from its first read on when it sends no install, as a worker one release older does", async () => {
    const { client, fleet, launches, rollout } = await unreadScenario();
    await rollout.tick();

    fleet.workers.refresh("wrk_new", { health: "running", host: hostOf(undefined) });

    expect(countedVersions(fleet.workers.views(), INSTALL), "counted by the daily check").toEqual([
      "0.10.0",
    ]);
    await rollout.tick();
    expect(client.calls, "sent its update").toContain("daemon.update");
    expect(launches, "the gateway waits for it").toEqual([]);
  });
});
