import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import type { FleetStep } from "./fleet-rollout.js";
import { buildFleet, GATEWAY_PREFIX, REQUEST, requestOptions, tick } from "./test-fleet.js";
import {
  addWorker,
  GATEWAY_VERSION,
  memoryFile,
  rolloutOver,
  type RolloutFleet,
} from "./test-fleet-rollout.js";
import { grantFixture, leaseFixture, noCapacityError } from "./test-support.js";

const MINUTE = 60_000;
const SENT = [{ version: GATEWAY_VERSION }];

const WAITING = [
  {
    id: "req_1",
    requesterId: "local-agent",
    spec: { platform: "ios" as const, model: "iPhone 17" },
    createdAt: 1,
    stage: "starting" as const,
  },
];

function lost(code: "DAEMON_STOPPING" | "DAEMON_CONNECTION_LOST"): SimlockError {
  return new SimlockError(code, "transport", "gone", {});
}

function reconnect(fleet: RolloutFleet, id: string, version: string): void {
  fleet.workers.connected(id, undefined, version);
  fleet.workers.refresh(id, { health: "running" });
}

function failureAt(at: number) {
  return {
    stage: "restarting" as const,
    from: "0.11.0",
    to: GATEWAY_VERSION,
    message: "it did not start",
    at,
  };
}

function ownUpdate(step: () => FleetStep | null = () => ({ ok: true, to: "0.13.0" })) {
  const started: string[] = [];
  let checks = 0;
  let refusal: SimlockError | undefined;
  return {
    started,
    checks: () => checks,
    refuse: (error: SimlockError | undefined) => {
      refusal = error;
    },
    options: {
      step,
      update: {
        ready: () => true,
        requireInstall: async () => {
          checks += 1;
          if (refusal !== undefined) throw refusal;
        },
        start: async (to: string) => started.push(to),
      },
    },
  };
}

// why: the rollout is a part of the decomposed gateway module; what it does after a failure turns on the order of ticks and view changes, which no route forces.
describe("the fleet rollout after a halted canary", () => {
  it("waits 10 minutes for the canary that follows a failed one too", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const second = addWorker(fleet, "wrk_b", "0.11.0");
    const third = addWorker(fleet, "wrk_c", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
    await rollout.tick();
    fleet.workers.disconnected("wrk_a");
    await rollout.tick();
    expect(file.record.halted).toMatchObject({ workerId: "wrk_a", reason: "worker-unhealthy" });

    fleet.clock.advance(60 * MINUTE);
    await rollout.resume();
    await rollout.tick();
    expect(second.updateInputs, "the new canary").toEqual(SENT);
    fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION });
    await rollout.tick();
    fleet.clock.advance(10 * MINUTE - 1);
    await rollout.tick();
    expect(third.updateInputs, "within the new canary's 10 minutes").toEqual([]);

    fleet.clock.advance(1);
    await rollout.tick();
    expect(third.updateInputs).toEqual(SENT);
  });
});

describe("the fleet rollout's idle worker", () => {
  it.each([
    ["has a request a device is starting for", { waiting: WAITING }, { waiting: [] }],
    [
      "is starting and has reported no leases",
      { health: "starting" as const },
      { health: "running" as const, leases: [] },
    ],
  ])(
    "sends a held worker that %s its update only once it is idle, and passes it over after 30 minutes",
    async (_name, busy, idle) => {
      const fleet = buildFleet();
      const first = addWorker(fleet, "wrk_a", "0.11.0");
      fleet.workers.refresh("wrk_a", busy);
      const rollout = rolloutOver(fleet);
      await rollout.tick();
      expect(fleet.workers.view("wrk_a")?.held).toBe(true);
      expect(first.updateInputs).toEqual([]);
      fleet.workers.refresh("wrk_a", idle);
      await rollout.tick();
      expect(first.updateInputs).toEqual(SENT);

      const other = buildFleet();
      const never = addWorker(other, "wrk_a", "0.11.0");
      const next = addWorker(other, "wrk_b", "0.11.0");
      other.workers.refresh("wrk_a", busy);
      const passing = rolloutOver(other);
      await passing.tick();
      other.clock.advance(30 * MINUTE);
      await passing.tick();
      expect(other.workers.view("wrk_a")?.held).not.toBe(true);
      expect(never.updateInputs).toEqual([]);
      expect(next.updateInputs, "one that is never idle does not stall the rest").toEqual(SENT);
    },
  );
});

describe("the fleet rollout and work the gateway gave a worker its view does not show yet", () => {
  it("sends a held worker no update while a lease request is out to it, also past the gateway's own wait for the answer, nor while the lease it granted is held", async () => {
    const fleet = buildFleet({ leaseRequestTimeoutMs: MINUTE });
    const worker = addWorker(fleet, "wrk_a", "0.11.0");
    let grant = (): void => undefined;
    worker.requestLeaseQueue.push({
      kind: "grant",
      grant: grantFixture(),
      beforeGrant: () =>
        new Promise<void>((resolve) => {
          grant = resolve;
        }),
    });
    const rollout = rolloutOver(fleet);
    const request = fleet.coordinator.request(REQUEST, requestOptions());
    await tick();
    expect(worker.calls).toContain(`lease.request:${GATEWAY_PREFIX}agent-1`);
    await rollout.tick();
    expect(fleet.workers.view("wrk_a")?.held).toBe(true);
    expect(worker.updateInputs, "the request is with the worker").toEqual([]);

    grant();
    const { lease } = await request;
    await rollout.tick();
    expect(worker.updateInputs, "no view lists the lease yet").toEqual([]);

    await fleet.coordinator.release(lease.id);
    await rollout.tick();
    expect(worker.updateInputs).toEqual(SENT);

    const late = buildFleet({ leaseRequestTimeoutMs: MINUTE });
    const slow = addWorker(late, "wrk_a", "0.11.0");
    let refuse = (): void => undefined;
    slow.requestLeaseQueue.push({
      kind: "grant",
      grant: grantFixture(),
      beforeGrant: () =>
        new Promise<void>((_resolve, reject) => {
          refuse = () => reject(noCapacityError());
        }),
    });
    const passing = rolloutOver(late);
    const given = late.coordinator.request(REQUEST, requestOptions());
    const ended = expect(given).rejects.toMatchObject({ code: "WORKER_UNREACHABLE" });
    await tick();
    late.clock.advance(MINUTE);
    await ended;
    await passing.tick();
    expect(slow.updateInputs, "the worker still works on it").toEqual([]);
    refuse();
    await tick();
    await passing.tick();
    expect(slow.updateInputs).toEqual(SENT);
  });

  it("sends a held worker no update while it installs a runtime a waiting request needs", async () => {
    const fleet = buildFleet({ downloads: { policy: "workers" } });
    const worker = addWorker(fleet, "wrk_a", "0.11.0");
    fleet.workers.refresh("wrk_a", { downloads: { policy: "on-request", timeoutMs: 60 * MINUTE } });
    let fail = (): void => undefined;
    worker.installComponentHandler = () =>
      new Promise((_resolve, reject) => {
        fail = () => reject(new SimlockError("INTERNAL", "domain", "no room on disk", {}));
      });
    const rollout = rolloutOver(fleet);
    const request = fleet.coordinator.request(
      { ...REQUEST, osVersion: "27.0" },
      requestOptions({ allowDownload: true }),
    );
    const ended = expect(request).rejects.toMatchObject({ code: "RUNTIME_MISSING" });
    await tick();
    expect(worker.calls).toContain("component.install:ios:27.0");
    await rollout.tick();
    expect(fleet.workers.view("wrk_a")?.held).toBe(true);
    expect(worker.updateInputs).toEqual([]);

    fail();
    await ended;
    await rollout.tick();
    expect(worker.updateInputs).toEqual(SENT);
  });
});

describe("the fleet rollout and a sent worker that waits for a lease", () => {
  it.each(["connected", "incompatible"] as const)(
    "halts nothing however long a worker that is %s waits, shows it busy, and counts its 30 minutes from the end of the wait",
    async (connection) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const next = addWorker(fleet, "wrk_b", "0.11.0", 1);
      if (connection === "incompatible") {
        const protocol = { gateway: { max: 9, min: 9 }, worker: { max: 8, min: 8 } };
        fleet.workers.incompatible("wrk_a", undefined, protocol, "0.11.0");
      }
      const file = memoryFile();
      const rollout = rolloutOver(fleet, 1, file);
      await rollout.tick();
      const update = { forced: false, from: "0.11.0", startedAt: 1, to: GATEWAY_VERSION };
      fleet.workers.refresh("wrk_a", {
        leases: [leaseFixture("local", "dev_1")],
        update: { ...update, stage: "waiting", leases: 1 },
      });
      await rollout.tick();
      for (let minutes = 0; minutes < 90; minutes += 5) {
        fleet.clock.advance(5 * MINUTE);
        await rollout.tick();
      }
      expect(file.record.halted).toBeUndefined();
      expect(rollout.status().skipped).toContainEqual({ workerId: "wrk_a", reason: "busy" });
      if (connection === "connected") {
        fleet.workers.refresh("wrk_b", { leases: [] });
        await rollout.tick();
        expect(next.updateInputs, "it still takes the one place there is").toEqual([]);
      }

      fleet.workers.refresh("wrk_a", { leases: [], update: { ...update, stage: "installing" } });
      await rollout.tick();
      expect(rollout.status().skipped, "it is on its way").not.toContainEqual({
        workerId: "wrk_a",
        reason: "busy",
      });
      fleet.clock.advance(30 * MINUTE - 1);
      await rollout.tick();
      expect(file.record.halted).toBeUndefined();
      fleet.clock.advance(1);
      await rollout.tick();
      expect(file.record.halted).toMatchObject({ workerId: "wrk_a", reason: "worker-unhealthy" });
    },
  );
});

describe("the fleet rollout's update call that lost its uplink", () => {
  async function lostSend() {
    const fleet = buildFleet();
    const first = addWorker(fleet, "wrk_a", "0.11.0");
    const second = addWorker(fleet, "wrk_b", "0.11.0", 1);
    first.updateFailWith = lost("DAEMON_CONNECTION_LOST");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    first.updateFailWith = undefined;
    fleet.workers.disconnected("wrk_a");
    fleet.workers.refresh("wrk_b", { leases: [] });
    fleet.clock.advance(MINUTE);
    await rollout.tick();
    return { fleet, first, second, file, rollout };
  }

  it("keeps the worker's slot while it is away, and halts for the failure it reports of that update", async () => {
    const { fleet, second, file, rollout } = await lostSend();
    expect(second.updateInputs, "maxUnavailable is 1 and the first may be down").toEqual([]);

    reconnect(fleet, "wrk_a", "0.11.0");
    fleet.workers.refresh("wrk_a", { lastUpdateFailure: failureAt(fleet.clock.now()) });
    await rollout.tick();

    expect(file.record.halted).toMatchObject({ workerId: "wrk_a", reason: "worker-failed" });
    expect(second.updateInputs).toEqual([]);
  });

  it("halts when the worker is not back within 30 minutes", async () => {
    const { fleet, file, rollout } = await lostSend();
    fleet.clock.advance(29 * MINUTE);
    await rollout.tick();
    expect(file.record.halted).toMatchObject({
      reason: "worker-unhealthy",
      message: "worker wrk_a was not back on 0.12.0 within 30 minutes",
    });
  });

  it("sends the update again to a worker that is back without it, not to one that is installing it, and waits for it to be idle with no health deadline", async () => {
    const { fleet, first, file, rollout } = await lostSend();
    reconnect(fleet, "wrk_a", "0.11.0");
    fleet.workers.refresh("wrk_a", {
      update: {
        forced: false,
        from: "0.11.0",
        stage: "installing",
        startedAt: 1,
        to: GATEWAY_VERSION,
      },
    });
    await rollout.tick();
    expect(first.updateInputs, "it took the first call").toHaveLength(1);

    fleet.workers.refresh("wrk_a", { update: null, waiting: WAITING });
    await rollout.tick();
    fleet.clock.advance(28 * MINUTE);
    await rollout.tick();
    expect(first.updateInputs, "not idle").toHaveLength(1);
    expect(fleet.workers.view("wrk_a")?.held).toBe(true);
    fleet.workers.refresh("wrk_a", { waiting: [] });
    await rollout.tick();
    expect(first.updateInputs).toHaveLength(2);
    fleet.clock.advance(5 * MINUTE);
    await rollout.tick();
    expect(file.record.halted, "its 30 minutes run from the second call").toBeUndefined();
  });
});

describe("the gateway's own update while the last worker is watched", () => {
  it("starts only once that worker has stayed healthy for 10 minutes, and never when it fails them", async () => {
    for (const fails of [false, true]) {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const own = ownUpdate();
      const file = memoryFile();
      const rollout = rolloutOver(fleet, 1, file, undefined, own.options);
      await rollout.tick();
      fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
      await rollout.tick();
      fleet.clock.advance(10 * MINUTE - 1);
      await rollout.tick();
      expect(own.started, "within the 10 minutes").toEqual([]);

      if (fails) fleet.workers.refresh("wrk_a", { health: "failed" });
      fleet.clock.advance(1);
      await rollout.tick();
      expect(own.started).toEqual(fails ? [] : ["0.13.0"]);
      expect(file.record.halted?.reason).toBe(fails ? "worker-unhealthy" : undefined);
    }
  });
});

describe("the fleet rollout's rounds", () => {
  async function skippedIn(window: string) {
    const fleet = buildFleet();
    const client = addWorker(fleet, "wrk_a", "0.11.0");
    client.updateFailWith = new SimlockError("UPDATE_RESOLVE_FAILED", "domain", "no npm", {});
    const rollout = rolloutOver(fleet, 1, memoryFile(), window);
    if (window !== "00:00-01:00") await rollout.now();
    await rollout.tick();
    expect(rollout.status().skipped).toEqual([{ workerId: "wrk_a", reason: "resolve-failed" }]);
    client.updateFailWith = undefined;
    return { client, clock: fleet.clock, rollout };
  }

  it("tries a worker that now skipped outside the window again when the window opens", async () => {
    const { client, clock, rollout } = await skippedIn("01:00-02:00");
    clock.advance(61 * MINUTE);
    await rollout.tick();
    expect(client.updateInputs).toEqual([...SENT, ...SENT]);
  });

  it("tries a skipped worker again in the next window when the one it was skipped in ended during a pause", async () => {
    const { client, clock, rollout } = await skippedIn("00:00-01:00");
    await rollout.pause();
    clock.advance(61 * MINUTE);
    await rollout.tick();
    clock.advance(23 * 60 * MINUTE);
    await rollout.resume();
    await rollout.tick();
    expect(client.updateInputs).toEqual([...SENT, ...SENT]);
  });
});

describe("the fleet rollout's halt on a full disk", () => {
  it("is announced once, stands, and is written as soon as the disk takes it", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0").updateFailWith = new SimlockError(
      "INTERNAL",
      "domain",
      "boom",
      {},
    );
    const next = addWorker(fleet, "wrk_b", "0.11.0", 1);
    const halts: unknown[] = [];
    fleet.eventBus.subscribe("fleet.update-halted", (event) => halts.push(event.payload));
    const file = memoryFile();
    const update = file.update;
    // why: the daemon's copy takes the change before its write to the disk fails.
    file.update = async (edit) => {
      edit(structuredClone(file.record));
      throw new Error("no space left on device");
    };
    const rollout = rolloutOver(fleet, 1, file);

    await expect(rollout.tick()).rejects.toThrow("no space left on device");
    fleet.workers.refresh("wrk_b", { leases: [] });
    await rollout.tick();

    expect(halts).toHaveLength(1);
    expect(rollout.status().halted).toMatchObject({ workerId: "wrk_a" });
    expect(next.updateInputs).toEqual([]);
    expect(file.record.halted, "the disk is still full").toBeUndefined();

    file.update = update;
    await rollout.tick();

    expect(file.record.halted).toMatchObject({ workerId: "wrk_a", reason: "worker-failed" });
    expect(halts).toHaveLength(1);
  });
});

describe("the fleet rollout's last skip", () => {
  it("names the worker that keeps the update back now, with no second event, and is gone once none does", async () => {
    const fleet = buildFleet();
    for (const id of ["wrk_a", "wrk_b"]) {
      addWorker(fleet, id, "0.11.0").updateFailWith = new SimlockError(
        "UPDATE_SHARED_INSTALL",
        "domain",
        "shared",
        {},
      );
    }
    const skips: unknown[] = [];
    fleet.eventBus.subscribe("daemon.update-skipped", (event) => skips.push(event.payload));
    const own = ownUpdate();
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, own.options);
    await rollout.tick();
    await rollout.tick();
    await rollout.tick();
    expect(rollout.status().lastSkip?.message).toContain("worker wrk_a runs 0.11.0");

    fleet.workers.refresh("wrk_a", { version: GATEWAY_VERSION });
    await rollout.tick();
    expect(rollout.status().lastSkip?.message).toContain("worker wrk_b runs 0.11.0");
    expect(skips).toHaveLength(1);

    fleet.workers.refresh("wrk_b", { version: GATEWAY_VERSION });
    expect(rollout.status().lastSkip).toBeNull();
  });
});

describe("the gateway's own update and a newer version on its disk", () => {
  it("starts nothing and asks npm nothing", async () => {
    const fleet = buildFleet();
    const own = ownUpdate();
    const asked: string[] = [];
    let newer = true;
    const update = {
      ...own.options.update,
      newerOnDisk: async (to: string) => {
        asked.push(to);
        return newer;
      },
    };
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, { ...own.options, update });
    await rollout.tick();
    expect(asked).toEqual(["0.13.0"]);
    expect(own.checks()).toBe(0);
    expect(own.started).toEqual([]);

    newer = false;
    await rollout.tick();
    expect(own.started).toEqual(["0.13.0"]);
  });
});

describe("the gateway's own update and npm", () => {
  it("asks npm for a refused install once in a round, however many views change, and again in the next or after now", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", GATEWAY_VERSION);
    const own = ownUpdate();
    own.refuse(new SimlockError("UPDATE_UNSUPPORTED_INSTALL", "domain", "by hand", {}));
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, own.options);
    for (let change = 0; change < 5; change += 1) await rollout.tick();
    expect(own.checks()).toBe(1);
    expect(rollout.status().lastSkip?.reason).toBe("unsupported-install");

    fleet.clock.advance(24 * 60 * MINUTE - MINUTE);
    await rollout.tick();
    expect(own.checks(), "the same local day").toBe(1);
    fleet.clock.advance(MINUTE);
    await rollout.tick();
    expect(own.checks(), "a new local day").toBe(2);

    own.refuse(undefined);
    await rollout.now();
    await rollout.tick();
    expect(own.started).toEqual(["0.13.0"]);
    expect(rollout.status().lastSkip).toBeNull();
  });
});

describe("a sent worker an operator removes", () => {
  it("halts nothing for its deadline while it is on no list, and halts for the failed update it reports when it joins again", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file);
    await rollout.tick();
    const failedAt = fleet.clock.now() + MINUTE;
    fleet.workers.disconnected("wrk_a");
    await fleet.workers.remove("wrk_a");
    fleet.clock.advance(31 * MINUTE);
    await rollout.tick();
    expect(file.record.halted).toBeUndefined();

    fleet.workers.connected("wrk_a", undefined, "0.11.0");
    fleet.workers.refresh("wrk_a", { health: "running", lastUpdateFailure: failureAt(failedAt) });
    await rollout.tick();
    expect(file.record.halted).toMatchObject({ workerId: "wrk_a", reason: "worker-failed" });
  });
});
