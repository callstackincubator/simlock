import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startVersionCheck } from "../daemon/version-check.js";
import { FakeNpmCli, type NpmJsonOutcome } from "../ports/service/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { harness, session } from "./test-dispatcher.js";
import { buildFleet, REQUEST, requestOptions, tick } from "./test-fleet.js";
import { SimlockError } from "../contract/errors/index.js";
import { testConfig } from "../core/testing.js";
import { autoUpdateStatusOf } from "../daemon/auto-update.js";
import { promiseState } from "../test-support/promise-state.js";
import { startFleetRolloutTicks } from "./fleet-rollout.js";
import {
  addWorker,
  GATEWAY_VERSION,
  memoryFile,
  rolloutOver,
  type RolloutFleet,
} from "./test-fleet-rollout.js";
import { grantFixture } from "./test-support.js";

interface Release {
  readonly oldestWorker?: string;
  readonly deprecated?: boolean;
}

// why: an npm that answers each `view` of a release from a table, in whatever order the step asks.
class ReleaseTable extends FakeNpmCli {
  constructor(private readonly releases: Readonly<Record<string, Release>>) {
    super({
      view: [{ ok: true, output: Object.keys(releases).at(-1) ?? "" }],
      versions: [{ ok: true, value: Object.keys(releases) }],
      times: [
        {
          ok: true,
          value: Object.fromEntries(Object.keys(releases).map((v) => [v, "1970-01-01T00:00:00Z"])),
        },
      ],
    });
  }

  override async field(spec: string, path: string): Promise<NpmJsonOutcome> {
    const release = this.releases[spec.slice("simlock@".length)];
    if (path === "deprecated") return { ok: true, value: release?.deprecated ? "no" : null };
    return { ok: true, value: release?.oldestWorker ?? null };
  }
}

// why: the step is resolved by the gateway's daily check and kept with the pick, so the rollout reads it and never runs npm on a tick.
async function dailyCheck(
  fleet: RolloutFleet,
  gateway: string,
  releases: Readonly<Record<string, Release>>,
) {
  const check = startVersionCheck({
    npm: new ReleaseTable(releases),
    clock: fleet.clock,
    logger: new NoopLogger(),
    enabled: true,
    auto: {
      policy: "latest",
      minAgeMs: 0,
      running: gateway,
      counted: () =>
        fleet.workers
          .views()
          .filter((view) => view.connection === "connected" && !view.drained)
          .flatMap((view) => (view.version === undefined ? [] : [view.version])),
    },
  });
  onTestFinished(() => check.dispose());
  await vi.waitFor(() => expect(check.pick()).not.toBeNull());
  return check;
}

interface Row {
  readonly name: string;
  readonly gateway: string;
  readonly releases: Readonly<Record<string, Release>>;
  readonly workers: ReadonlyArray<{
    readonly version: string;
    readonly drained?: true;
    readonly disconnected?: true;
  }>;
  readonly started: readonly string[];
  readonly skip?: "fleet-window";
  /** why: I4's text of the skip, as the status and the event carry it. */
  readonly message?: string;
  readonly window?: string;
  readonly halted?: true;
  readonly busy?: true;
  /** why: workers that connect after the daily check, as at a gateway's start, when the first check runs before any worker dialled in. */
  readonly later?: ReadonlyArray<{ readonly version: string }>;
}

async function addRowWorkers(fleet: RolloutFleet, workers: Row["workers"]): Promise<void> {
  for (const [index, { version, drained, disconnected }] of workers.entries()) {
    const id = `wrk_${index}`;
    addWorker(fleet, id, version);
    if (drained === true) await fleet.workers.setDrained(id, true);
    if (disconnected === true) fleet.workers.disconnected(id);
  }
}

function haltedRecord(to: string) {
  return {
    halted: {
      to,
      workerId: null,
      reason: "worker-failed",
      message: "worker wrk_0 failed to update (restarting): no",
      at: 1,
    },
  } as const;
}

const ROWS: readonly Row[] = [
  {
    name: "every worker on the gateway's release and a pick whose oldest worker is that release",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.11.0" }, { version: "0.11.0" }],
    started: ["0.12.0"],
  },
  {
    name: "two releases and a worker on the gateway's release: the nearer one, the farther serves no such worker",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" }, "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.11.0" }],
    started: ["0.12.0"],
  },
  {
    name: "the farther release after the nearer one's rollout",
    gateway: "0.12.0",
    releases: { "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.12.0" }],
    started: ["0.13.0"],
  },
  {
    name: "no workers",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [],
    started: ["0.12.0"],
  },
  {
    name: "only a drained worker on 0.10.0 and a release that serves no worker older than 0.12.0",
    gateway: "0.11.0",
    releases: { "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.10.0", drained: true }],
    started: ["0.13.0"],
  },
  {
    name: "a worker ahead of the gateway and the rest on its release",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.12.0" }, { version: "0.11.0" }, { version: "0.11.0" }],
    started: ["0.12.0"],
  },
  {
    name: "a disconnected worker on 0.10.0",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.10.0", disconnected: true }, { version: "0.11.0" }],
    started: ["0.12.0"],
  },
  {
    name: "only a disconnected worker on 0.10.0 and a release that serves no worker older than 0.12.0",
    gateway: "0.11.0",
    releases: { "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.10.0", disconnected: true }],
    started: ["0.13.0"],
  },
  {
    name: "the gateway's updater is busy with another attempt",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.11.0" }],
    started: [],
    busy: true,
  },
  {
    name: "a worker on 0.10.0 behind the gateway: that worker first",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.10.0" }],
    started: [],
  },
  {
    name: "the only release serves no worker older than itself, and the gateway's is older",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.11.0" }],
    started: [],
    skip: "fleet-window",
    message:
      "0.12.0 serves workers from 0.12.0 on, and wrk_0 runs 0.11.0: update the fleet by hand",
  },
  {
    name: "the nearer release is deprecated and the farther one skips a release",
    gateway: "0.11.0",
    releases: { "0.12.0": { deprecated: true }, "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [{ version: "0.11.0" }],
    started: [],
    skip: "fleet-window",
    message:
      "0.13.0 serves workers from 0.12.0 on, and wrk_0 runs 0.11.0: update the fleet by hand",
  },
  {
    name: "every release is deprecated: nothing to step to, so no skip says a release closed the window",
    gateway: "0.11.0",
    releases: { "0.12.0": { deprecated: true }, "0.13.0": { deprecated: true } },
    workers: [{ version: "0.11.0" }],
    started: [],
  },
  {
    name: "a worker that connected after the daily check is older than the step's oldest worker",
    gateway: "0.11.0",
    releases: { "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [],
    later: [{ version: "0.11.0" }],
    started: [],
    skip: "fleet-window",
    message:
      "0.13.0 serves workers from 0.12.0 on, and wrk_late0 runs 0.11.0: update the fleet by hand",
  },
  {
    name: "the daily check ran before any worker dialled in, and a worker on the gateway's release connects after it: the nearer release that serves it",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" }, "0.13.0": { oldestWorker: "0.12.0" } },
    workers: [],
    later: [{ version: "0.11.0" }],
    started: ["0.12.0"],
  },
  {
    name: "the rollout is halted and a newer release is picked",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.11.0" }],
    started: [],
    halted: true,
  },
  {
    name: "the window is closed",
    gateway: "0.11.0",
    releases: { "0.12.0": { oldestWorker: "0.11.0" } },
    workers: [{ version: "0.11.0" }],
    started: [],
    window: "01:00-02:00",
  },
];

// why: the rollout is a part of the decomposed gateway module, and its own update turns on many cases of releases and workers.
describe("the gateway's own update (ADR 0125 §6)", () => {
  it.each(ROWS)(
    "updates itself first, once, to the step the daily check resolved, when the fleet allows, and says each skip once: $name",
    async ({
      gateway,
      releases,
      workers,
      started: expected,
      skip,
      message,
      window,
      halted,
      later,
      busy,
    }) => {
      const fleet = buildFleet();
      await addRowWorkers(fleet, workers);
      const check = await dailyCheck(fleet, gateway, releases);
      for (const [index, { version }] of (later ?? []).entries()) {
        addWorker(fleet, `wrk_late${index}`, version);
      }
      const started: string[] = [];
      const file = memoryFile(halted === true ? haltedRecord(gateway) : {});
      const rollout = rolloutOver(fleet, 1, file, window, {
        version: gateway,
        step: () => check.pick(),
        update: {
          ready: () => busy !== true,
          requireInstall: async () => {},
          // why: a launch ends only when the daemon stops, so a second tick finds the first still running.
          start: async (to) => {
            started.push(to);
            return new Promise<boolean>(() => {});
          },
        },
      });
      const skips: unknown[] = [];
      fleet.eventBus.subscribe("daemon.update-skipped", (event) => skips.push(event.payload));

      await rollout.tick();
      await rollout.tick();

      expect(started).toEqual(expected);
      expect(rollout.status().lastSkip?.reason).toBe(skip);
      expect(rollout.status().lastSkip?.message).toBe(message);
      expect(skips).toHaveLength(skip === undefined ? 0 : 1);
    },
  );
});

describe("the gateway's own update and the fleet queue (ADR 0125 §6)", () => {
  it("starts nothing while a fleet request waits, skips as fleet-queue, and starts once the request is served", async () => {
    const fleet = buildFleet();
    const worker = addWorker(fleet, "wrk_a", "0.11.0");
    worker.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    worker.requestLeaseQueue.push({
      grant: grantFixture({ lease: { ...grantFixture().lease, id: "lse_2" } }),
      kind: "grant",
    });
    const updating = {
      forced: false,
      from: "0.11.0",
      stage: "installing" as const,
      startedAt: 1,
      to: "0.12.0",
    };
    fleet.workers.refresh("wrk_a", { update: updating });
    const waiting = fleet.coordinator.request(REQUEST, requestOptions());
    await tick();
    expect(fleet.coordinator.waitingRequests()).toHaveLength(1);
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    const started: string[] = [];
    const file = memoryFile();
    // why: the window is closed and only S1's `now` opens it, so a skip that dropped `now` would leave the later tick nothing to start in.
    const rollout = rolloutOver(fleet, 1, file, "01:00-02:00", {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: async (to) => {
          started.push(to);
          return true;
        },
      },
    });
    await rollout.now();

    await rollout.tick();

    expect(started).toEqual([]);
    expect(file.record.now).toBeDefined();
    expect(rollout.status().lastSkip).toMatchObject({
      reason: "fleet-queue",
      to: "0.12.0",
      message: "a fleet request is waiting",
    });
    const another = fleet.coordinator.request(REQUEST, requestOptions({ requesterId: "agent-2" }));
    const anotherState = promiseState(another);
    await tick();
    expect(anotherState.state).toBe("pending");

    fleet.workers.refresh("wrk_a", { update: null });
    await waiting;
    await another;
    await rollout.tick();

    expect(started).toEqual(["0.12.0"]);
  });

  it("refuses with DAEMON_UPDATING a request it would queue once its own update has started, and serves one a worker can take at once", async () => {
    const fleet = buildFleet();
    const worker = addWorker(fleet, "wrk_a", "0.11.0");
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    let ends: () => void = () => {};
    const running = new Promise<boolean>((resolve) => {
      ends = () => resolve(true);
    });
    onTestFinished(() => ends());
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: { ready: () => true, requireInstall: async () => {}, start: () => running },
    });
    await rollout.tick();
    worker.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });

    await expect(fleet.coordinator.request(REQUEST, requestOptions())).resolves.toBeDefined();

    fleet.workers.refresh("wrk_a", {
      update: { forced: false, from: "0.11.0", stage: "installing", startedAt: 1, to: "0.12.0" },
    });
    const refused = fleet.coordinator.request(REQUEST, requestOptions({ requesterId: "agent-2" }));
    const state = promiseState(refused);
    await tick();

    expect(state.state).toBe("rejected");
    await expect(refused).rejects.toMatchObject({ code: "DAEMON_UPDATING" });
  });
});

describe("the gateway's own update and a request a worker refuses (ADR 0125 §6)", () => {
  it("refuses with DAEMON_UPDATING a request a worker answered NO_CAPACITY after the update started, instead of queueing it again", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: () => new Promise(() => {}),
      },
    });
    await rollout.tick();

    const refused = fleet.coordinator.request(REQUEST, requestOptions());
    const state = promiseState(refused);
    await tick();

    expect(state.state).toBe("rejected");
    await expect(refused).rejects.toMatchObject({ code: "DAEMON_UPDATING" });
  });
});

describe("the gateway's own update with no release to resolve (ADR 0125 §6, I12)", () => {
  it("says resolve-failed once when the daily check's lookup failed", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", GATEWAY_VERSION);
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      step: () => ({ ok: false, message: "could not resolve simlock@latest: registry down" }),
    });
    const skips: unknown[] = [];
    fleet.eventBus.subscribe("daemon.update-skipped", (event) => skips.push(event.payload));

    await rollout.tick();
    await rollout.tick();

    expect(skips).toEqual([
      {
        to: null,
        reason: "resolve-failed",
        message: "could not resolve simlock@latest: registry down",
      },
    ]);
    expect(rollout.status().lastSkip).toMatchObject({ reason: "resolve-failed", to: null });
  });
});

describe("the gateway's own update ending after its start returned (ADR 0125 §6)", () => {
  it("ends the refusal and halts gateway-failed at once when the update fails, so a request queues again with no tick of the clock between", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    let ready = true;
    const file = memoryFile();
    const rollout = rolloutOver(fleet, 1, file, undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => ready,
        requireInstall: async () => {},
        start: async () => {
          ready = false;
          return true;
        },
      },
    });
    await rollout.tick();
    await tick(64);
    fleet.workers.refresh("wrk_a", {
      update: { forced: false, from: "0.11.0", stage: "installing", startedAt: 1, to: "0.12.0" },
    });
    const refused = fleet.coordinator.request(REQUEST, requestOptions());
    await expect(refused).rejects.toMatchObject({ code: "DAEMON_UPDATING" });

    const ticks = startFleetRolloutTicks({
      clock: fleet.clock,
      eventBus: fleet.eventBus,
      logger: new NoopLogger(),
      rollout,
      workers: fleet.workers,
    });
    onTestFinished(() => ticks.dispose());
    ready = true;
    file.record = {
      ...file.record,
      failed: { from: "0.11.0", to: "0.12.0", stage: "installing" },
    };
    fleet.eventBus.emit(
      "daemon.update-failed",
      { from: "0.11.0", message: "no", stage: "installing", to: "0.12.0" },
      "update-coordinator",
    );
    await tick(64);
    const queued = promiseState(
      fleet.coordinator.request(REQUEST, requestOptions({ requesterId: "agent-2" })),
    );
    await tick();

    expect(queued.state).toBe("pending");
    expect(file.record.halted).toMatchObject({ reason: "gateway-failed" });
  });
});

describe("the gateway's own update, refused (ADR 0125 §6)", () => {
  it.each([
    { at: "requireInstall", code: "UPDATE_UNSUPPORTED_INSTALL", skip: "unsupported-install" },
    { at: "requireInstall", code: "UPDATE_SHARED_INSTALL", skip: "shared-install" },
    { at: "start", code: "UPDATE_RESOLVE_FAILED", skip: "resolve-failed" },
    { at: "requireInstall", code: "UPDATE_DATABASE_NEWER", skip: "database-newer" },
    { at: "start", code: "DAEMON_STOPPING", skip: undefined },
  ] as const)(
    "$code from $at: skip $skip, and the refusal ends so a request queues again",
    async ({ at, code, skip }) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
      const refusal = new SimlockError(code, "domain", "refused", {});
      const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
        version: "0.11.0",
        step: () => check.pick(),
        update: {
          ready: () => true,
          requireInstall: async () => {
            if (at === "requireInstall") throw refusal;
          },
          start: async () => {
            throw refusal;
          },
        },
      });

      await rollout.tick();
      await tick();
      fleet.workers.refresh("wrk_a", {
        update: { forced: false, from: "0.11.0", stage: "installing", startedAt: 1, to: "0.12.0" },
      });
      const queued = promiseState(fleet.coordinator.request(REQUEST, requestOptions()));
      await tick();

      expect(rollout.status().lastSkip?.reason).toBe(skip);
      expect(queued.state).toBe("pending");
    },
  );
});

describe("the gateway's own update after a refused release (ADR 0125 §6)", () => {
  it("tries a newer release in the same round, and asks for the refused one only once", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const asked: string[] = [];
    const started: string[] = [];
    let to = "0.12.0";
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => ({ ok: true, to, oldestWorker: "0.11.0" }),
      update: {
        requireInstall: async (release) => {
          asked.push(release);
          if (release === "0.12.0") {
            throw new SimlockError("UPDATE_DATABASE_NEWER", "domain", "refused", {});
          }
        },
        start: async (release) => {
          started.push(release);
          return true;
        },
      },
    });

    await rollout.tick();
    await rollout.tick();
    to = "0.13.0";
    await rollout.tick();
    await tick();

    expect({ asked, started }).toEqual({ asked: ["0.12.0", "0.13.0"], started: ["0.13.0"] });
  });
});

describe("the gateway's own update to a release nobody can prove to be ours (ADR 0147 §4)", () => {
  it.each(["the install check", "the start"] as const)(
    "halts once with the reason when %s says so, checks it no more until a resume, and then goes on",
    async (at) => {
      const fleet = buildFleet();
      addWorker(fleet, "wrk_a", "0.11.0");
      const halts: unknown[] = [];
      fleet.eventBus.subscribe("fleet.update-halted", ({ payload }) => halts.push(payload));
      let wrong = true;
      const asked: string[] = [];
      const started: string[] = [];
      const answer = (where: typeof at) => {
        if (where !== at) return;
        asked.push(where);
        if (wrong) throw new SimlockError("UPDATE_NOT_VERIFIED", "domain", "npm has none", {});
      };
      const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
        version: "0.11.0",
        step: () => ({ ok: true, to: "0.12.0", oldestWorker: "0.11.0" }),
        update: {
          requireInstall: async () => answer("the install check"),
          start: async (to) => {
            answer("the start");
            started.push(to);
            return true;
          },
        },
      });

      await rollout.tick();
      await tick();
      await rollout.tick();
      await rollout.tick();
      const halt = {
        to: "0.12.0",
        workerId: null,
        reason: "gateway-failed",
        message: "npm has none",
      };
      expect(rollout.report().halted).toMatchObject(halt);
      expect(halts).toEqual([halt]);
      expect(asked).toHaveLength(1);

      wrong = false;
      await rollout.resume();
      await rollout.tick();
      await tick();
      expect(started).toEqual(["0.12.0"]);
    },
  );

  it("keeps the operator's update now through the halt, so a resume outside the window goes on", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    let wrong = true;
    const started: string[] = [];
    const rollout = rolloutOver(fleet, 1, memoryFile(), "02:00-03:00", {
      version: "0.11.0",
      step: () => ({ ok: true, to: "0.12.0", oldestWorker: "0.11.0" }),
      update: {
        requireInstall: async () => {
          if (wrong) throw new SimlockError("UPDATE_NOT_VERIFIED", "domain", "npm has none", {});
        },
        start: async (to) => {
          started.push(to);
          return true;
        },
      },
    });
    await rollout.now();
    await rollout.tick();
    expect(rollout.report().halted).toMatchObject({ reason: "gateway-failed" });

    wrong = false;
    await rollout.resume();
    await rollout.tick();
    await tick();
    expect(started).toEqual(["0.12.0"]);
  });

  it("queues requests again after a refused start whose halt the disk did not take", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const file = memoryFile();
    const full: typeof file = {
      ...file,
      update: async (edit) => {
        edit(await file.read());
        throw new Error("ENOSPC: no space left on device");
      },
    };
    const refuseQueuing = vi.spyOn(fleet.coordinator, "refuseQueuing");
    const rollout = rolloutOver(fleet, 1, full, undefined, {
      version: "0.11.0",
      step: () => ({ ok: true, to: "0.12.0", oldestWorker: "0.11.0" }),
      update: {
        start: async () => {
          throw new SimlockError("UPDATE_NOT_VERIFIED", "domain", "npm has none", {});
        },
      },
    });
    await rollout.tick();
    await tick();
    expect(refuseQueuing.mock.calls).toEqual([[true], [false]]);
  });
});

describe("the gateway's own update and a pause during its install check (ADR 0125 §6)", () => {
  it("starts nothing and refuses nothing when the rollout is paused while the install is being checked", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    const started: string[] = [];
    let pause: () => Promise<void> = async () => {};
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => true,
        requireInstall: () => pause(),
        start: async (to) => {
          started.push(to);
          return true;
        },
      },
    });
    pause = () => rollout.pause();

    await rollout.tick();
    fleet.workers.refresh("wrk_a", {
      update: { forced: false, from: "0.11.0", stage: "installing", startedAt: 1, to: "0.12.0" },
    });
    const queued = promiseState(fleet.coordinator.request(REQUEST, requestOptions()));
    await tick();

    expect(started).toEqual([]);
    expect(queued.state).toBe("pending");
  });
});

describe("the gateway's own update and a worker that refused (ADR 0125 §6)", () => {
  it("starts nothing while a worker behind it refused its update, skipped as workers-behind and naming that worker", async () => {
    const fleet = buildFleet();
    const refusing = addWorker(fleet, "wrk_a", "0.10.0");
    refusing.updateFailWith = new SimlockError("UPDATE_SHARED_INSTALL", "domain", "shared", {});
    const check = await dailyCheck(fleet, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    const started: string[] = [];
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: async (to) => {
          started.push(to);
          return true;
        },
      },
    });

    await rollout.tick();
    await rollout.tick();

    expect(started).toEqual([]);
    expect(rollout.status().lastSkip).toMatchObject({
      reason: "workers-behind",
      to: "0.12.0",
      message: "worker wrk_a runs 0.10.0, behind this gateway (shared-install)",
    });
  });
});

describe("the gateway's status.get (ADR 0125, I6)", () => {
  it("carries the rollout's last skip and, after a halt, its halt", async () => {
    const config = testConfig({ update: { auto: "latest" } });
    let rollout: ReturnType<typeof rolloutOver> | undefined;
    const gateway = harness({
      autoUpdate: () =>
        autoUpdateStatusOf(config, rollout?.status().lastSkip ?? null, null, rollout?.status()),
    });
    const worker = addWorker(gateway, "wrk_a", "0.11.0");
    worker.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    gateway.workers.refresh("wrk_a", {
      update: { forced: false, from: "0.11.0", stage: "installing", startedAt: 1, to: "0.12.0" },
    });
    const waiting = gateway.coordinator.request(REQUEST, requestOptions());
    await tick();
    const check = await dailyCheck(gateway, "0.11.0", { "0.12.0": { oldestWorker: "0.11.0" } });
    const file = memoryFile();
    rollout = rolloutOver(gateway, 1, file, undefined, {
      version: "0.11.0",
      step: () => check.pick(),
    });

    await rollout.tick();
    const skipped = await gateway.dispatcher.dispatch("status.get", {}, session());

    expect(skipped.daemon.autoUpdate).toMatchObject({
      policy: "latest",
      halted: null,
      lastSkip: { reason: "fleet-queue", to: "0.12.0" },
    });

    gateway.workers.refresh("wrk_a", { update: null });
    await waiting;
    file.record = { ...file.record, failed: { from: "0.11.0", to: "0.12.0", stage: "installing" } };
    await rollout.tick();
    const halted = await gateway.dispatcher.dispatch("status.get", {}, session());

    expect(halted.daemon.autoUpdate?.halted).toMatchObject({
      reason: "gateway-failed",
      to: "0.12.0",
    });
  });
});

describe("the gateway's own update and a worker that joins during its install check (ADR 0125 §6)", () => {
  it.each([
    {
      name: "the nearer release serves it",
      releases: { "0.12.0": { oldestWorker: "0.11.0" }, "0.13.0": { oldestWorker: "0.12.0" } },
      started: ["0.12.0"],
      skip: undefined,
    },
    {
      name: "no release serves it",
      releases: { "0.13.0": { oldestWorker: "0.12.0" } },
      started: [],
      skip: "fleet-window",
    },
  ] as const)(
    "a worker on the gateway's release that connects while the install is checked is served by the step it needs: $name",
    async ({ releases, started: expected, skip }) => {
      const fleet = buildFleet();
      const check = await dailyCheck(fleet, "0.11.0", releases);
      const started: string[] = [];
      const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
        version: "0.11.0",
        step: () => check.pick(),
        update: {
          ready: () => true,
          requireInstall: async () => {
            addWorker(fleet, "wrk_late", "0.11.0");
          },
          start: async (to) => {
            started.push(to);
            return new Promise<boolean>(() => {});
          },
        },
      });

      await rollout.tick();

      expect(started).toEqual(expected);
      expect(rollout.status().lastSkip?.reason).toBe(skip);
    },
  );
});
