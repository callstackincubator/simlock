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

function rolloutHarness(
  options: {
    readonly file?: ReturnType<typeof memoryFile>;
    readonly off?: boolean;
    readonly window?: string;
  } = {},
) {
  const file = options.file ?? memoryFile();
  let rollout: FleetRollout | undefined;
  const fleet = harness({
    updateControl: (over) => {
      const current = options.off === true ? undefined : rolloutOver(over, 1, file, options.window);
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
    const stopped = rolloutHarness({ file: memoryFile({ halted }) });
    const waiting = addWorker(stopped.fleet, "wrk_a", "0.11.0");
    await stopped.tick();
    expect(waiting.updateInputs).toEqual([]);

    const afterResume = await stopped.fleet.dispatcher.dispatch("update.resume", {}, session());
    await stopped.tick();

    expect(afterResume.autoUpdate.halted).toBeNull();
    expect(afterResume.rollout?.halted).toBeNull();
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
  it("refuses now while halted and pause and now with update.auto off as BAD_REQUEST, and lets a halt be seen and resumed with it off", async () => {
    const halted = rolloutHarness({ file: memoryFile({ halted: HALTED }) });
    await halted.tick();
    await expect(
      halted.fleet.dispatcher.dispatch("update.now", {}, session()),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "the rollout is halted: run simlock update resume first",
    });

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
