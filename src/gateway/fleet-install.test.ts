import { describe, expect, it } from "vitest";
import type { ComponentInstallInput, ComponentInstallOutput } from "../admin/index.js";
import { SimlockError } from "../contract/errors/index.js";
import { DispatchError } from "../dispatch/index.js";
import { QueueTimeoutError } from "../leasing/errors/index.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import { RequestCancelledError } from "./queue.js";
import type { WorkerRegistry } from "./worker-registry.js";
import { promiseState } from "../test-support/promise-state.js";
import { INSTALL_BACKSTOP_MARGIN_MS } from "./component-relay.js";
import {
  buildFleet,
  connectWorker,
  GATEWAY_PREFIX,
  REQUEST,
  requestOptions,
  roomierIos,
  saturatedIos,
  tick,
} from "./test-fleet.js";
import { catalogFixture, grantFixture, ScriptedWorkerClient } from "./test-support.js";

const DOWNLOADS_TIMEOUT_MS = 600_000;
const MISSING = { ...REQUEST, osVersion: "16.4" };

// why: FleetInstalls is a part of the decomposed fleet coordinator; its ordering (which worker is asked, when a waiter queues) cannot be forced through one public call, so these tests drive the coordinator with scripted workers and read the install calls.
describe("FleetLeaseCoordinator installs a missing runtime for a lease request, then routes it (ADR 0115)", () => {
  it("refuses a request that would queue for an install with DAEMON_UPDATING and asks no worker to install while the gateway updates", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    const installs: ComponentInstallInput[] = [];
    client.installComponentHandler = async (input) => {
      installs.push(input);
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    coordinator.refuseQueuing(true);

    const ended = coordinator
      .request(MISSING, requestOptions({ allowDownload: true }))
      .catch((error: unknown) => error);
    await tick();

    expect(await ended).toMatchObject({ code: "DAEMON_UPDATING" });
    expect(installs).toEqual([]);
    expect(coordinator.waitingRequests()).toEqual([]);
  });

  it("asks one worker to install the exact version, lists the request as installing meanwhile, then grants it on the worker that lists the version", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    const installs: ComponentInstallInput[] = [];
    let waitingDuringInstall: ReturnType<typeof coordinator.waitingRequests> = [];
    client.installComponentHandler = async (input, options) => {
      installs.push(input);
      options.onProgress?.({ stage: "waiting" });
      options.onProgress?.({ fraction: 0.456, stage: "downloading" });
      waitingDuringInstall = coordinator.waitingRequests();
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        runtimes: ["26.0", "16.4"],
      });
    client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    const progress: unknown[] = [];

    const grant = await coordinator.request(
      MISSING,
      requestOptions({ allowDownload: true, onProgress: (update) => progress.push(update) }),
    );

    expect(installs).toEqual([
      {
        model: "iPhone 17",
        platform: "ios",
        requesterId: `${GATEWAY_PREFIX}agent-1`,
        version: "16.4",
      },
    ]);
    expect(waitingDuringInstall).toEqual([
      expect.objectContaining({ stage: "installing", workerId: "wrk_a" }),
    ]);
    expect(waitingDuringInstall[0]).not.toHaveProperty("queuePosition");
    expect(waitingDuringInstall[0]).not.toHaveProperty("reason");
    expect(progress).toEqual([
      { component: "16.4", stage: "downloading", waiting: true },
      { component: "16.4", percent: 46, stage: "downloading", waiting: false },
    ]);
    expect(directory.catalogRefreshCalls).toEqual(["wrk_a"]);
    expect(grant.lease.worker?.id).toBe("wrk_a");
    expect(coordinator.waitingRequests()).toEqual([]);
  });
});

const REDROID = { model: "Pixel 8", osVersion: "33", platform: "android" } as const;
const REDROID_SHAPE = { models: ["Pixel 8"], platform: "android" } as const;

describe("FleetLeaseCoordinator installs a Redroid request's image as redroid-<level> (ADR 0115)", () => {
  it("asks the worker for redroid-<level>, names it as the downloading frames' component, and ends the request not-served when the worker installed it but the catalog lists the level with no pair", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS, ...REDROID_SHAPE });
    workers.refresh("wrk_a", { capabilities: [{ name: "redroid", state: "available" }] });
    const installs: ComponentInstallInput[] = [];
    client.installComponentHandler = async (input, options) => {
      installs.push(input);
      options.onProgress?.({ stage: "waiting" });
      options.onProgress?.({ fraction: 0.5, stage: "downloading" });
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    directory.onRefresh = (workerId) => {
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        modelRuntimes: { "Pixel 8": ["30"] },
        refreshOnly: true,
        runtimes: ["30", "33"],
        ...REDROID_SHAPE,
      });
      workers.refresh(workerId, { capabilities: [{ name: "redroid", state: "available" }] });
    };
    const progress: unknown[] = [];

    const pending = coordinator
      .request(
        REDROID,
        requestOptions({
          allowDownload: true,
          onProgress: (update) => progress.push(update),
          requires: ["redroid"],
        }),
      )
      .catch((caught: unknown) => caught);
    const state = promiseState(pending);
    await tick(100);

    expect(state.state).toBe("fulfilled");
    const outcome = await pending;

    expect(installs.map((input) => input.version)).toEqual(["redroid-33"]);
    expect(progress).toEqual([
      { component: "redroid-33", stage: "downloading", waiting: true },
      { component: "redroid-33", percent: 50, stage: "downloading", waiting: false },
    ]);
    expect(outcome).toMatchObject({
      code: "RUNTIME_MISSING",
      details: { osVersion: "33", reason: "not-served" },
    });
  });
});

describe("FleetLeaseCoordinator installs nothing for a request it refuses for another reason (ADR 0115 §1)", () => {
  it("ends a request for a model no worker lists with UNKNOWN_MODEL and asks no worker to install", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    const asked: ComponentInstallInput[] = [];
    client.installComponentHandler = async (input) => {
      asked.push(input);
      return installed(input);
    };

    const outcome = await coordinator
      .request({ ...MISSING, model: "iPhone 99" }, requestOptions({ allowDownload: true }))
      .catch((caught: unknown) => caught);

    expect(outcome).toMatchObject({ code: "UNKNOWN_MODEL" });
    expect(asked).toEqual([]);
  });

  it("ends a request a worker refused with RUNTIME_MISSING with that refusal and asks no worker to install", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    const other = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    directory.add("wrk_b", other);
    connectWorker(workers, "wrk_a", {
      downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
      runtimes: ["26.0", "16.4"],
    });
    connectWorker(workers, "wrk_b", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    const asked: ComponentInstallInput[] = [];
    for (const scripted of [client, other]) {
      scripted.installComponentHandler = async (input) => {
        asked.push(input);
        return installed(input);
      };
    }
    client.requestLeaseQueue.push({
      error: new SimlockError("RUNTIME_MISSING", "domain", "worker a has no such runtime", {
        downloadable: true,
        osVersion: "16.4",
        platform: "ios",
      }),
      kind: "error",
    });

    const outcome = await coordinator
      .request(MISSING, requestOptions({ allowDownload: true }))
      .catch((caught: unknown) => caught);

    expect(outcome).toMatchObject({ code: "RUNTIME_MISSING" });
    expect(asked).toEqual([]);
  });
});

describe("FleetLeaseCoordinator keeps a request whose installed version has no free capacity waiting (ADR 0115 §1)", () => {
  it("sends the queued frame with its position once the install ends, then grants the request when capacity frees", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    client.installComponentHandler = async (input, options) => {
      options.onProgress?.({ fraction: 0.5, stage: "downloading" });
      return installed(input);
    };
    // why: another request takes the capacity while the install runs, so the view the install ends with has none.
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        capacity: saturatedIos(),
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        refreshOnly: true,
        runtimes: ["26.0", "16.4"],
      });
    client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    const progress: unknown[] = [];

    const outcome = coordinator.request(
      MISSING,
      requestOptions({ allowDownload: true, onProgress: (update) => progress.push(update) }),
    );
    const state = promiseState(outcome);
    await tick(100);

    expect(state.state).toBe("pending");
    expect(progress).toEqual([
      { component: "16.4", percent: 50, stage: "downloading", waiting: false },
      { queuePosition: 1, stage: "queued" },
    ]);
    expect(coordinator.waitingRequests()).toEqual([expect.objectContaining({ stage: "queued" })]);

    connectWorker(workers, "wrk_a", {
      capacity: roomierIos(),
      downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
      refreshOnly: true,
      runtimes: ["26.0", "16.4"],
    });
    await tick(100);

    expect(state.state).toBe("fulfilled");
    expect((await outcome).lease.worker?.id).toBe("wrk_a");
  });

  it("sends the queued frame and emits lease.queued once when the worker the install finished on answers NO_CAPACITY", async () => {
    const { coordinator, directory, eventBus, workers } = buildFleet({
      downloads: { policy: "workers" },
    });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    client.installComponentHandler = async (input, options) => {
      options.onProgress?.({ fraction: 0.5, stage: "downloading" });
      return installed(input);
    };
    // why: the view the install ends with shows room, so the walk picks the worker, which then refuses (a stale view).
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        refreshOnly: true,
        runtimes: ["26.0", "16.4"],
      });
    const queuedEvents: unknown[] = [];
    eventBus.subscribe("lease.queued", (envelope) => queuedEvents.push(envelope.payload));
    const progress: unknown[] = [];

    const outcome = coordinator.request(
      MISSING,
      requestOptions({ allowDownload: true, onProgress: (update) => progress.push(update) }),
    );
    const state = promiseState(outcome);
    await tick(100);

    expect(state.state).toBe("pending");
    expect(progress).toEqual([
      { component: "16.4", percent: 50, stage: "downloading", waiting: false },
      { queuePosition: 1, stage: "queued" },
    ]);
    expect(queuedEvents).toEqual([expect.objectContaining({ queuePosition: 1 })]);
  });

  it("emits lease.queued once for a request already queued on a full worker when a refresh drops its version and an install then ends with no room", async () => {
    const { coordinator, directory, eventBus, workers } = buildFleet({
      downloads: { policy: "workers" },
    });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    const full = {
      capacity: saturatedIos(),
      downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
      refreshOnly: true,
    };
    connectWorker(workers, "wrk_a", { ...full, refreshOnly: false, runtimes: ["26.0", "16.4"] });
    const installs: unknown[] = [];
    client.installComponentHandler = async (input) => {
      installs.push(input);
      return installed(input);
    };
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, { ...full, runtimes: ["26.0", "16.4"] });
    const queuedEvents: unknown[] = [];
    eventBus.subscribe("lease.queued", (envelope) => queuedEvents.push(envelope.payload));

    void coordinator.request(MISSING, requestOptions({ allowDownload: true })).catch(() => {});
    await tick(100);
    expect(queuedEvents).toHaveLength(1);

    connectWorker(workers, "wrk_a", { ...full, runtimes: ["26.0"] });
    await tick(100);

    expect(installs).toHaveLength(1);
    expect(queuedEvents).toHaveLength(1);
  });

  it("ends a request already queued on a full worker with timeout when the worker, once it had room, answered PROVISION_FAILED after the version left its catalog and an install then ended", async () => {
    const { clock, coordinator, directory, workers } = buildFleet({
      downloads: { policy: "workers" },
    });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    const full = { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS, refreshOnly: true };
    connectWorker(workers, "wrk_a", {
      ...full,
      capacity: saturatedIos(),
      refreshOnly: false,
      runtimes: ["26.0", "16.4"],
    });
    const installs: unknown[] = [];
    client.installComponentHandler = async (input) => {
      installs.push(input);
      return installed(input);
    };
    // why: the worker drops the version while it answers, as one whose runtime was removed does.
    client.requestLease = async () => {
      connectWorker(workers, "wrk_a", { ...full, capacity: roomierIos(), runtimes: ["26.0"] });
      throw new SimlockError("PROVISION_FAILED", "domain", "boom", {});
    };
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, { ...full, capacity: roomierIos(), runtimes: ["26.0"] });

    const outcome = coordinator
      .request(MISSING, requestOptions({ allowDownload: true, timeoutMs: 30_000 }))
      .catch((caught: unknown) => caught);
    await tick(100);
    expect(coordinator.waitingRequests()).toEqual([expect.objectContaining({ stage: "queued" })]);

    connectWorker(workers, "wrk_a", {
      ...full,
      capacity: roomierIos(),
      runtimes: ["26.0", "16.4"],
    });
    await tick(100);
    expect(installs).toHaveLength(1);
    clock.advance(30_000);
    await tick(100);

    expect(await Promise.race([outcome, "pending"])).toBeInstanceOf(QueueTimeoutError);
    expect(coordinator.waitingRequests()).toEqual([]);
  });
});

describe("FleetLeaseCoordinator ends a request cancelled or timed out while its install runs, and ignores the install's late answer (ADR 0115 §1)", () => {
  it.each([
    { late: "installed", reason: "cancelled", end: "cancel" },
    { late: "failed", reason: "cancelled", end: "cancel" },
    { late: "installed", reason: "timeout", end: "timeout" },
    { late: "failed", reason: "timeout", end: "timeout" },
  ] as const)(
    "ends it $reason, then a late $late answer neither grants it nor asks another worker",
    async ({ late, reason, end }) => {
      const { clock, coordinator, directory, eventBus, workers } = buildFleet({
        downloads: { policy: "workers" },
      });
      const clients = { wrk_a: new ScriptedWorkerClient(), wrk_b: new ScriptedWorkerClient() };
      const calls = { wrk_a: 0, wrk_b: 0 };
      let answer: () => void = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      for (const [workerId, client] of Object.entries(clients) as [
        "wrk_a" | "wrk_b",
        ScriptedWorkerClient,
      ][]) {
        directory.add(workerId, client);
        connectWorker(workers, workerId, { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
        client.installComponentHandler = async (input) => {
          calls[workerId] += 1;
          await answered;
          if (late === "failed") throw new Error("disk full");
          return installed(input);
        };
      }
      directory.onRefresh = (workerId) =>
        connectWorker(workers, workerId, {
          downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
          refreshOnly: true,
          runtimes: ["26.0", "16.4"],
        });
      const rejected: unknown[] = [];
      eventBus.subscribe("lease.rejected", (envelope) => rejected.push(envelope.payload));

      const outcome = coordinator
        .request(MISSING, requestOptions({ allowDownload: true, timeoutMs: 30_000 }))
        .catch((caught: unknown) => caught);
      await tick(100);
      expect(coordinator.waitingRequests()).toEqual([
        expect.objectContaining({ stage: "installing", workerId: "wrk_a" }),
      ]);
      if (end === "cancel") expect(await coordinator.cancelPending("agent-1")).toBe("cancelled");
      else clock.advance(30_000);
      await tick(100);

      expect(await outcome).toBeInstanceOf(
        end === "cancel" ? RequestCancelledError : QueueTimeoutError,
      );
      expect(rejected).toEqual([expect.objectContaining({ reason })]);
      expect(coordinator.waitingRequests()).toEqual([]);

      answer();
      await tick(100);

      expect(calls).toEqual({ wrk_a: 1, wrk_b: 0 });
      expect(clients.wrk_a.lastRequestLeaseInput).toBeUndefined();
      expect(rejected).toHaveLength(1);
    },
  );
});

describe("FleetLeaseCoordinator picks the worker to install on (ADR 0115 §3)", () => {
  const GB = 1024 ** 3;
  const installingNow = [
    { component: "16.4", platform: "ios", since: 1_000, state: "downloading", waiters: 1 },
  ] as const;
  const capability = [{ name: "agent-device", state: "available" }] as const;
  type WorkerOverrides = NonNullable<Parameters<typeof connectWorker>[2]>;

  interface Row {
    readonly name: string;
    readonly setup: (workers: WorkerRegistry) => void;
    readonly worker?: { readonly wrk_a?: WorkerOverrides; readonly wrk_b?: WorkerOverrides };
    readonly request?: Parameters<FleetLeaseCoordinator["request"]>[0];
    readonly options?: Parameters<typeof requestOptions>[0];
    readonly asked: "wrk_a" | "wrk_b";
  }

  const ROWS: readonly Row[] = [
    {
      name: "the worker with the most free disk",
      worker: { wrk_a: { freeDiskBytes: 10 * GB }, wrk_b: { freeDiskBytes: 50 * GB } },
      setup: () => {},
      asked: "wrk_b",
    },
    {
      name: "a worker already installing that component, over one with more free disk",
      worker: { wrk_a: { freeDiskBytes: GB }, wrk_b: { freeDiskBytes: 50 * GB } },
      setup: (workers) => workers.refresh("wrk_a", { installs: [...installingNow] }),
      asked: "wrk_a",
    },
    {
      name: "a worker already installing redroid-<level> for a Redroid request, over one with more free disk",
      worker: {
        wrk_a: { freeDiskBytes: 50 * GB, models: ["Pixel 8"], platform: "android" },
        wrk_b: { freeDiskBytes: GB, models: ["Pixel 8"], platform: "android" },
      },
      setup: (workers) => {
        const redroid = { name: "redroid", state: "available" } as const;
        workers.refresh("wrk_a", { capabilities: [redroid] });
        workers.refresh("wrk_b", {
          capabilities: [redroid],
          installs: [{ ...installingNow[0], component: "redroid-33", platform: "android" }],
        });
      },
      request: { model: "Pixel 8", osVersion: "33", platform: "android" },
      options: { requires: ["redroid"] },
      asked: "wrk_b",
    },
    {
      name: "the worker with more free disk, over one installing a different component",
      worker: { wrk_a: { freeDiskBytes: GB }, wrk_b: { freeDiskBytes: 50 * GB } },
      setup: (workers) =>
        workers.refresh("wrk_a", { installs: [{ ...installingNow[0], component: "17.0" }] }),
      asked: "wrk_b",
    },
    {
      name: "a worker with a disk reading, over one with none",
      worker: { wrk_b: { freeDiskBytes: 1 } },
      setup: () => {},
      asked: "wrk_b",
    },
    {
      name: "the lower id when nothing else tells the workers apart",
      setup: () => {},
      asked: "wrk_a",
    },
    {
      name: "not a drained worker",
      setup: (workers) => workers.setDrained("wrk_a", true),
      asked: "wrk_b",
    },
    {
      name: "not a disconnected worker",
      setup: (workers) => workers.disconnected("wrk_a"),
      asked: "wrk_b",
    },
    {
      name: "not a worker whose protocol is incompatible",
      setup: (workers) =>
        workers.incompatible(
          "wrk_a",
          undefined,
          { gateway: { max: 1, min: 1 }, worker: { max: 99, min: 99 } },
          "9.9.9",
        ),
      asked: "wrk_b",
    },
    {
      name: "not a worker that does not serve the requested mode",
      setup: () => {},
      worker: { wrk_a: { modes: ["full"] } },
      request: { ...MISSING, mode: "slim" },
      asked: "wrk_b",
    },
    {
      name: "not a worker that lacks a capability the request requires",
      setup: (workers) => {
        workers.refresh("wrk_a", { capabilities: [] });
        workers.refresh("wrk_b", { capabilities: [...capability] });
      },
      options: { requires: ["agent-device"] },
      asked: "wrk_b",
    },
    {
      name: "not a worker that lists no such model",
      worker: { wrk_a: { models: ["iPad Pro"] } },
      setup: () => {},
      asked: "wrk_b",
    },
    {
      name: "not a worker with no catalog for the platform",
      worker: { wrk_a: { platform: "android" } },
      setup: () => {},
      asked: "wrk_b",
    },
    {
      name: "not a worker that cannot keep the categories the request excepts",
      setup: (workers) => {
        for (const [workerId, slimCategories] of [
          ["wrk_a", []],
          ["wrk_b", ["store"]],
        ] as const) {
          workers.refresh(workerId, {
            catalog: catalogFixture([
              {
                defaultMode: "slim",
                models: ["iPhone 17"],
                platform: "ios",
                runtimes: ["26.0"],
                slimCategories: [...slimCategories],
              },
            ]).platforms,
          });
        }
      },
      request: { ...MISSING, except: ["store"] },
      asked: "wrk_b",
    },
    {
      name: "a full worker, since an install needs no free device",
      worker: {
        wrk_a: { capacity: saturatedIos(), freeDiskBytes: 50 * GB },
        wrk_b: { freeDiskBytes: GB },
      },
      setup: () => {},
      asked: "wrk_a",
    },
  ];

  it.each(ROWS)("asks $name", async (row) => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const asked: string[] = [];
    for (const workerId of ["wrk_a", "wrk_b"] as const) {
      const client = new ScriptedWorkerClient();
      client.installComponentHandler = async (input) => {
        asked.push(workerId);
        return installed(input);
      };
      directory.add(workerId, client);
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        ...row.worker?.[workerId],
      });
    }
    row.setup(workers);
    void coordinator
      .request(row.request ?? MISSING, requestOptions({ allowDownload: true, ...row.options }))
      .catch(() => undefined);
    await tick(100);

    expect(asked).toEqual([row.asked]);
  });

  it("asks no worker that reports no downloads.timeoutMs", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const asked: string[] = [];
    for (const workerId of ["wrk_a", "wrk_b"] as const) {
      const client = new ScriptedWorkerClient();
      client.installComponentHandler = async (input) => {
        asked.push(workerId);
        return installed(input);
      };
      directory.add(workerId, client);
      connectWorker(
        workers,
        workerId,
        workerId === "wrk_a" ? {} : { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS },
      );
    }
    void coordinator
      .request(MISSING, requestOptions({ allowDownload: true }))
      .catch(() => undefined);
    await tick(100);

    expect(asked).toEqual(["wrk_b"]);
  });

  it.each([
    {
      name: "workers, iOS, installed",
      answer: "installed",
      downloads: { policy: "workers" },
      platform: "ios",
    },
    {
      name: "an allowlist that covers iOS, already installed",
      answer: "already-installed",
      downloads: { allow: { ios: ">=16.0 <26" }, policy: "allowlist" },
      platform: "ios",
    },
    {
      name: "an allowlist that covers Android, installed",
      answer: "installed",
      downloads: { allow: { android: "33" }, policy: "allowlist" },
      platform: "android",
    },
    {
      name: "an allowlist that covers Android, already installed",
      answer: "already-installed",
      downloads: { allow: { android: ">=33" }, policy: "allowlist" },
      platform: "android",
    },
  ] as const)(
    "grants a request after $name, once that worker's view is read again with its catalog",
    async ({ answer, downloads, platform }) => {
      const { coordinator, directory, workers } = buildFleet({ downloads });
      const client = new ScriptedWorkerClient();
      directory.add("wrk_a", client);
      const version = platform === "ios" ? "16.4" : "33";
      const shape = platform === "ios" ? {} : { models: ["Pixel 8"], platform: "android" as const };
      connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS, ...shape });
      client.installComponentHandler = async (input) => ({
        component: input.version,
        outcome: answer,
        platform: input.platform,
        version: input.version,
      });
      directory.onRefresh = (workerId) =>
        connectWorker(workers, workerId, {
          downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
          refreshOnly: true,
          runtimes: ["26.0", version],
          ...shape,
        });
      client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
      const request =
        platform === "ios" ? MISSING : { model: "Pixel 8", osVersion: version, platform };

      const outcome = coordinator.request(request, requestOptions({ allowDownload: true }));
      await tick(100);

      expect(directory.catalogRefreshCalls).toEqual(["wrk_a"]);
      expect((await outcome).lease.worker?.id).toBe("wrk_a");
    },
  );
});

type Handler = (input: ComponentInstallInput) => Promise<ComponentInstallOutput>;

const installed: Handler = async (input) => ({
  component: input.version,
  outcome: "installed",
  platform: input.platform,
  version: input.version,
});

const failing =
  (error: Error): Handler =>
  async () => {
    throw error;
  };

const refusal = new SimlockError(
  "DOWNLOADS_DISABLED",
  "domain",
  'Downloads are disabled by configuration: downloads.policy is "never"',
  { policy: "never" },
);

const outOfRange = new SimlockError(
  "RUNTIME_MISSING",
  "domain",
  "iPhone 17 supports iOS 26.0 and later; iOS 16.4 is out of range",
  { downloadable: false, osVersion: "16.4", platform: "ios" },
);

const unknownModel = new SimlockError("UNKNOWN_MODEL", "domain", "Unknown model: iPhone 17", {
  model: "iPhone 17",
  platform: "ios",
});

describe("FleetLeaseCoordinator moves a request's install to the next worker, or ends the request (ADR 0115 §3, §5)", () => {
  const missing = (rest: string): string => `Runtime missing for ios 16.4: ${rest}`;

  interface Row {
    readonly name: string;
    /** why: each worker's answer to `component.install`; `"hang"` never answers. */
    readonly answers: Readonly<Record<string, Handler | "hang">>;
    /** why: workers that report no `downloads.timeoutMs`, as one not yet read. */
    readonly unread?: readonly string[];
    readonly noClient?: readonly string[];
    readonly granted?: string;
    readonly rejected?: { readonly message: string; readonly reason: string };
    readonly asked: Readonly<Record<string, number>>;
  }

  const ROWS: readonly Row[] = [
    {
      name: "wrk_a refuses, wrk_b installs",
      answers: { wrk_a: failing(refusal), wrk_b: installed },
      granted: "wrk_b",
      asked: { wrk_a: 1, wrk_b: 1 },
    },
    {
      name: "wrk_a fails, wrk_b fails",
      answers: {
        wrk_a: failing(new Error("disk full on a")),
        wrk_b: failing(new Error("disk full on b")),
      },
      rejected: {
        message: missing("the install on worker wrk_b failed: disk full on b"),
        reason: "install-failed",
      },
      asked: { wrk_a: 1, wrk_b: 1 },
    },
    {
      name: "wrk_a never answers, wrk_b installs",
      answers: { wrk_a: "hang", wrk_b: installed },
      granted: "wrk_b",
      asked: { wrk_a: 1, wrk_b: 1 },
    },
    {
      name: "wrk_a has no live client, wrk_b installs",
      answers: { wrk_a: installed, wrk_b: installed },
      noClient: ["wrk_a"],
      granted: "wrk_b",
      asked: { wrk_a: 0, wrk_b: 1 },
    },
    {
      name: "wrk_a answers that the model cannot run the version",
      answers: { wrk_a: failing(outOfRange), wrk_b: installed },
      rejected: {
        message: missing(`worker wrk_a cannot run iPhone 17 on it: ${outOfRange.message}`),
        reason: "not-served",
      },
      asked: { wrk_a: 1, wrk_b: 0 },
    },
    {
      name: "wrk_a answers that the model is unknown",
      answers: { wrk_a: failing(unknownModel), wrk_b: installed },
      rejected: {
        message: missing(`worker wrk_a cannot run iPhone 17 on it: ${unknownModel.message}`),
        reason: "not-served",
      },
      asked: { wrk_a: 1, wrk_b: 0 },
    },
    {
      name: "no worker reports a downloads.timeoutMs",
      answers: { wrk_a: installed, wrk_b: installed },
      unread: ["wrk_a", "wrk_b"],
      rejected: {
        message: missing("no worker that could serve this request can take the install"),
        reason: "install-failed",
      },
      asked: { wrk_a: 0, wrk_b: 0 },
    },
  ];

  it.each(ROWS)(
    "$name: asks the next worker, never one twice, and ends the request when none is left",
    async (row) => {
      const { clock, coordinator, directory, eventBus, workers } = buildFleet({
        downloads: { policy: "workers" },
      });
      const calls: Record<string, number> = { wrk_a: 0, wrk_b: 0 };
      for (const workerId of ["wrk_a", "wrk_b"]) {
        const client = new ScriptedWorkerClient();
        const answer = row.answers[workerId];
        client.installComponentHandler = async (input) => {
          calls[workerId] = (calls[workerId] ?? 0) + 1;
          if (answer === "hang") return new Promise<never>(() => {});
          return (answer ?? installed)(input);
        };
        client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
        directory.add(workerId, client);
        connectWorker(
          workers,
          workerId,
          row.unread?.includes(workerId) === true
            ? {}
            : { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS },
        );
        if (row.noClient?.includes(workerId) === true) directory.reachableButNoClient.add(workerId);
      }
      directory.onRefresh = (workerId) =>
        connectWorker(workers, workerId, {
          downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
          runtimes: ["26.0", "16.4"],
        });
      const rejected: unknown[] = [];
      eventBus.subscribe("lease.rejected", (envelope) => rejected.push(envelope.payload));

      const outcome = coordinator
        .request(MISSING, requestOptions({ allowDownload: true }))
        .catch((caught: unknown) => caught);
      const state = promiseState(outcome);
      await tick(100);
      if (row.answers.wrk_a === "hang") {
        clock.advance(DOWNLOADS_TIMEOUT_MS + INSTALL_BACKSTOP_MARGIN_MS);
        await tick(100);
      }
      expect(state.state).toBe("fulfilled");
      const result = await outcome;

      expect(calls).toEqual(row.asked);
      if (row.granted !== undefined) {
        expect((result as { lease: { worker?: { id: string } } }).lease.worker?.id).toBe(
          row.granted,
        );
      } else {
        expect(result).toBeInstanceOf(DispatchError);
        expect(result).toMatchObject({
          code: "RUNTIME_MISSING",
          details: {
            downloadable: false,
            osVersion: "16.4",
            platform: "ios",
            reason: row.rejected?.reason,
          },
          message: row.rejected?.message,
        });
        expect(rejected).toEqual([expect.objectContaining({ reason: "unresolvable-spec" })]);
      }
    },
  );

  it("keeps a request waiting while the installing worker's catalog lacks the version or lists it only as a level an image tag reaches, then grants it once listed, ends it not-served when the catalog lists the version but no pair, and ends it timeout when the catalog never lists it", async () => {
    for (const listing of ["pair", "tag-only-then-pair", "no-pair", "never"] as const) {
      const listsPair = listing === "pair" || listing === "tag-only-then-pair";
      const { clock, coordinator, directory, workers } = buildFleet({
        downloads: { policy: "workers" },
      });
      const refusing = new ScriptedWorkerClient();
      refusing.installComponentHandler = failing(refusal);
      directory.add("wrk_a", refusing);
      connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
      const client = new ScriptedWorkerClient();
      directory.add("wrk_b", client);
      connectWorker(workers, "wrk_b", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
      let installCalls = 0;
      client.installComponentHandler = async (input) => {
        installCalls += 1;
        return installed(input);
      };
      client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
      const outcome = coordinator
        .request(MISSING, requestOptions({ allowDownload: true, timeoutMs: 30_000 }))
        .catch((caught: unknown) => caught);
      const state = promiseState(outcome);
      await tick(100);

      expect(installCalls).toBe(1);
      expect(state.state).toBe("pending");
      expect(coordinator.waitingRequests()).toEqual([expect.objectContaining({ stage: "queued" })]);

      if (listing === "never") {
        clock.advance(30_000);
        await tick(100);
        expect(state.state).toBe("fulfilled");
        expect(await outcome).toBeInstanceOf(QueueTimeoutError);
        expect(installCalls, listing).toBe(1);
        continue;
      }
      if (listing === "tag-only-then-pair") {
        connectWorker(workers, "wrk_b", {
          downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
          refreshOnly: true,
          runtimes: ["26.0", "16.4"],
          tagOnlyRuntimes: { "iPhone 17": ["16.4"] },
        });
        await tick(100);
        expect(state.state, listing).toBe("pending");
        expect(coordinator.waitingRequests()).toEqual([
          expect.objectContaining({ stage: "queued" }),
        ]);
      }
      connectWorker(workers, "wrk_b", {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        refreshOnly: true,
        runtimes: ["26.0", "16.4"],
        ...(listsPair ? {} : { modelRuntimes: { "iPhone 17": ["26.0"] } }),
      });
      await tick(100);
      expect(state.state).toBe("fulfilled");
      const result = await outcome;

      expect(installCalls).toBe(1);
      if (listsPair) {
        expect((result as { lease: { worker?: { id: string } } }).lease.worker?.id).toBe("wrk_b");
      } else {
        expect(result).toMatchObject({
          code: "RUNTIME_MISSING",
          details: { reason: "not-served" },
          message: missing("worker wrk_b installed it, but no worker pairs iPhone 17 with it"),
        });
      }
    }
  });
});
