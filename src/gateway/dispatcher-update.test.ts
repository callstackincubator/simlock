import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import type { AutoUpdateStatus } from "../contract/index.js";
import type { FleetRollout, FleetRolloutOptions } from "./fleet-rollout.js";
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

function rolloutHarness(
  options: {
    readonly file?: ReturnType<typeof memoryFile>;
    readonly off?: boolean;
    readonly window?: string;
    readonly rollout?: Partial<FleetRolloutOptions>;
  } = {},
) {
  const file = options.file ?? memoryFile();
  let rollout: FleetRollout | undefined;
  const fleet = harness({
    updateControl: (over) => {
      const current =
        options.off === true
          ? undefined
          : rolloutOver(over, 1, file, options.window, options.rollout);
      rollout = current;
      return gatewayUpdateControl({
        autoUpdate: () => {
          const { halted, paused } = current?.status() ?? {
            halted: file.record.halted ?? null,
            paused: file.record.paused === true,
          };
          return { ...AUTO, policy: options.off === true ? "off" : "latest", halted, paused };
        },
        file,
        rollout: current,
      });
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

const OWN_INSTALL = "install-of-the-gateway";

describe("update.status on a gateway, worker states and steps", () => {
  it("shows a held worker with its leases, a worker past the gateway as ahead, and leaves out a disconnected worker never sent and the worker on the gateway's install", async () => {
    const { fleet, tick } = rolloutHarness({ rollout: { install: OWN_INSTALL } });
    addWorker(fleet, "wrk_a", "0.11.0", 1);
    addWorker(fleet, "wrk_b", "0.13.0");
    addWorker(fleet, "wrk_c", "0.11.0");
    fleet.workers.disconnected("wrk_c");
    addWorker(fleet, "wrk_joined", "0.11.0");
    fleet.workers.refresh("wrk_joined", {
      host: { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install: OWN_INSTALL },
    });
    await tick();

    const answer = await fleet.dispatcher.dispatch("update.status", {}, session());

    expect(answer.rollout?.workers).toEqual([
      {
        workerId: "wrk_a",
        version: "0.11.0",
        state: "held",
        heldAt: fleet.clock.now(),
        leases: 1,
      },
      { workerId: "wrk_b", version: "0.13.0", state: "ahead" },
    ]);
  });

  it("answers for a worker that claims a version or a label past the report's bounds, and lists one whose status stayed unread for 10 minutes as skipped (workers-behind)", async () => {
    const { fleet, tick } = rolloutHarness();
    addWorker(fleet, "wrk_long", "0.13.0".padEnd(200, "9"), 0, "m".repeat(300));
    fleet.workers.connected("wrk_unread", undefined, "0.11.0");
    await tick();
    const status = async () =>
      (await fleet.dispatcher.dispatch("update.status", {}, session())).rollout?.workers;
    const long = {
      workerId: "wrk_long",
      version: "0.13.0".padEnd(64, "9"),
      label: "m".repeat(128),
      state: "ahead",
    };
    expect(await status(), "a worker just connected is still being read").toEqual([long]);

    fleet.clock.advance(10 * 60_000);
    expect(await status()).toEqual([
      long,
      {
        workerId: "wrk_unread",
        version: "0.11.0",
        state: "skipped",
        skipReason: "workers-behind",
      },
    ]);
  });

  it("names the step canary before a worker is back, workers once one is, gateway when only the gateway is behind, done when nothing is, and halted with the version the halt names", async () => {
    const steps = [
      { workers: [["wrk_a", "0.11.0"]], step: "canary", to: GATEWAY_VERSION },
      {
        workers: [
          ["wrk_a", "0.11.0"],
          ["wrk_b", GATEWAY_VERSION],
        ],
        step: "workers",
        to: GATEWAY_VERSION,
      },
      {
        workers: [["wrk_a", GATEWAY_VERSION]],
        pick: { ok: true as const, to: "0.13.0" },
        step: "gateway",
        states: ["next"],
        to: "0.13.0",
      },
      {
        workers: [["wrk_a", GATEWAY_VERSION]],
        step: "done",
        states: ["done"],
        to: GATEWAY_VERSION,
      },
      {
        workers: [["wrk_a", "0.11.0"]],
        halted: { ...HALTED, to: "0.13.0" },
        step: "halted",
        to: "0.13.0",
      },
    ] as const;

    for (const row of steps) {
      const { fleet, tick } = rolloutHarness({
        ...("halted" in row ? { file: memoryFile({ halted: row.halted }) } : {}),
        rollout: { step: () => ("pick" in row ? row.pick : null) },
      });
      for (const [id, version] of row.workers) addWorker(fleet, id, version);
      // why: the halt is read from the file by a tick, as the daemon's ticks do before a status is asked.
      if ("halted" in row) await tick();

      const answer = await fleet.dispatcher.dispatch("update.status", {}, session());

      expect(answer.rollout, row.step).toMatchObject({ step: row.step, to: row.to });
      if ("states" in row) {
        expect(
          answer.rollout?.workers.map((worker) => worker.state),
          `${row.step}: a worker still on the old release is not done`,
        ).toEqual(row.states);
      }
    }
  });
});

describe("update.status's step, read off the workers the rollout counts", () => {
  it("stays canary while only the worker on the gateway's install, or a drained one, is on the gateway's release", async () => {
    const { fleet } = rolloutHarness({ rollout: { install: OWN_INSTALL } });
    addWorker(fleet, "wrk_a", "0.11.0", 1);
    addWorker(fleet, "wrk_drained", GATEWAY_VERSION);
    await fleet.workers.setDrained("wrk_drained", true);
    addWorker(fleet, "wrk_joined", GATEWAY_VERSION);
    fleet.workers.refresh("wrk_joined", {
      host: { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install: OWN_INSTALL },
    });
    const step = async () =>
      (await fleet.dispatcher.dispatch("update.status", {}, session())).rollout?.step;

    expect(await step()).toBe("canary");

    addWorker(fleet, "wrk_b", GATEWAY_VERSION);
    expect(await step()).toBe("workers");
  });
});

describe("update.pause, update.resume and update.now on a gateway", () => {
  it("pause releases the holds and starts nothing more, resume clears a halt so the worker is sent its update, and now starts outside the window; each answers the status it left", async () => {
    const paused = rolloutHarness();
    const first = addWorker(paused.fleet, "wrk_a", "0.11.0");
    const second = addWorker(paused.fleet, "wrk_b", "0.11.0");
    await paused.tick();
    expect(first.updateInputs).toHaveLength(1);

    const afterPause = await paused.fleet.dispatcher.dispatch("update.pause", {}, session());
    await paused.tick();

    expect(afterPause.autoUpdate.paused).toBe(true);
    expect(afterPause.rollout?.step).toBe("paused");
    expect(paused.fleet.workers.view("wrk_a")?.held).not.toBe(true);
    expect(second.updateInputs).toEqual([]);

    const halted = {
      to: GATEWAY_VERSION,
      workerId: "wrk_x",
      reason: "worker-failed" as const,
      message: "worker wrk_x failed to update (restarting): no start",
      at: 1,
    };
    const failed = { from: GATEWAY_VERSION, to: "0.13.0", stage: "restarting" };
    const stoppedFile = memoryFile({ halted, failed });
    const stopped = rolloutHarness({ file: stoppedFile });
    const waiting = addWorker(stopped.fleet, "wrk_a", "0.11.0");
    await stopped.tick();
    expect(waiting.updateInputs).toEqual([]);

    const afterResume = await stopped.fleet.dispatcher.dispatch("update.resume", {}, session());
    await stopped.tick();

    expect(afterResume.autoUpdate.halted).toBeNull();
    expect(afterResume.rollout?.halted).toBeNull();
    expect(stoppedFile.record.failed).toBeUndefined();
    expect(waiting.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);

    const closed = rolloutHarness({ window: "01:00-02:00" });
    const outside = addWorker(closed.fleet, "wrk_a", "0.11.0");
    await closed.tick();
    expect(outside.updateInputs).toEqual([]);

    await closed.fleet.dispatcher.dispatch("update.now", {}, session());
    await closed.tick();

    expect(outside.updateInputs).toEqual([{ version: GATEWAY_VERSION }]);
  });
});

const HALTED = {
  to: GATEWAY_VERSION,
  workerId: "wrk_x",
  reason: "worker-failed" as const,
  message: "worker wrk_x failed to update (restarting): no start",
  at: 1,
};

describe("update.pause, update.resume and update.now on a gateway that refuses or has update.auto off", () => {
  it("refuses now while halted, allows pause while halted, and refuses pause and now with update.auto off as BAD_REQUEST, and lets a halt be seen and resumed with it off", async () => {
    const halted = rolloutHarness({ file: memoryFile({ halted: HALTED }) });
    await halted.tick();
    await expect(
      halted.fleet.dispatcher.dispatch("update.now", {}, session()),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "the rollout is halted: run simlock update resume first",
    });

    const pausedWhileHalted = await halted.fleet.dispatcher.dispatch("update.pause", {}, session());
    expect(pausedWhileHalted.autoUpdate).toMatchObject({ paused: true, halted: HALTED });

    const file = memoryFile({ halted: HALTED });
    const off = rolloutHarness({ file, off: true });
    for (const call of ["update.pause", "update.now"] as const) {
      await expect(off.fleet.dispatcher.dispatch(call, {}, session())).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "automatic updates are off (update.auto)",
      });
    }
    const seen = await off.fleet.dispatcher.dispatch("update.status", {}, session());
    expect(seen.autoUpdate).toMatchObject({ policy: "off", halted: HALTED });
    expect(seen.rollout).toBeNull();

    const resumed = await off.fleet.dispatcher.dispatch("update.resume", {}, session());

    expect(resumed.autoUpdate.halted).toBeNull();
    expect(file.record.halted).toBeUndefined();
  });
});

describe("inbox.get on a gateway whose rollout is halted", () => {
  it("lists the halt as an update halted item on the worker it names, and none once resume has cleared it", async () => {
    const halted = rolloutHarness({ file: memoryFile({ halted: HALTED }) });
    await halted.tick();

    const before = await halted.fleet.dispatcher.dispatch("inbox.get", {}, session());
    await halted.fleet.dispatcher.dispatch("update.resume", {}, session());
    const after = await halted.fleet.dispatcher.dispatch("inbox.get", {}, session());

    expect(before.items).toMatchObject([
      {
        condition: "update halted",
        group: "Needs a look",
        halt: { workerId: "wrk_x", to: HALTED.to, reason: "worker-failed" },
        key: "wrk_x/update-halted",
      },
    ]);
    expect(after.items).toEqual([]);
  });
});

describe("a worker id of the accepted 128 characters", () => {
  const LONG_ID = "w".repeat(128);

  it("is listed whole by update.status, and by a halt in update.status and inbox.get", async () => {
    const listed = rolloutHarness();
    addWorker(listed.fleet, LONG_ID, "0.11.0");
    await listed.tick();

    const status = await listed.fleet.dispatcher.dispatch("update.status", {}, session());

    expect(status.rollout?.workers.map((worker) => worker.workerId)).toEqual([LONG_ID]);

    const halt = { ...HALTED, workerId: LONG_ID };
    const halted = rolloutHarness({ file: memoryFile({ halted: halt }) });
    addWorker(halted.fleet, LONG_ID, "0.11.0");
    await halted.tick();

    const seen = await halted.fleet.dispatcher.dispatch("update.status", {}, session());
    const inbox = await halted.fleet.dispatcher.dispatch("inbox.get", {}, session());

    expect(seen.autoUpdate.halted?.workerId).toBe(LONG_ID);
    expect(inbox.items).toMatchObject([
      { condition: "update halted", halt: { workerId: LONG_ID } },
    ]);
  });
});
