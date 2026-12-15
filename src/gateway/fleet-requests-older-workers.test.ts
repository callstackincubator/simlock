import { describe, expect, it } from "vitest";
import { SimlockError } from "../contract/errors/index.js";
import { PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { grantFixture, ScriptedWorkerClient } from "./test-support.js";
import { buildFleet, connectWorker, REQUEST, requestOptions, tick } from "./test-fleet.js";

const OLDER_VERSION = PROTOCOL_VERSION_RANGE.max - 1;

// why: the walk's memo of a worker that refused a request as bad is what these cases cross; a worker is "older" when its session negotiated a version below the gateway's own max.
describe("FleetLeaseCoordinator and a worker an older release refuses the request as bad (ADR 0126 §4)", () => {
  function fleetOf(
    versions: Readonly<Record<string, number>>,
    options: { readonly runtimes?: Readonly<Record<string, readonly string[]>> } = {},
  ) {
    const harness = buildFleet(
      options.runtimes === undefined ? {} : { downloads: { policy: "workers" } },
    );
    const clients: Record<string, ScriptedWorkerClient> = {};
    for (const [id, version] of Object.entries(versions)) {
      const client = new ScriptedWorkerClient();
      client.protocolVersion = version;
      client.requestLeaseDefault = {
        error: new SimlockError("BAD_REQUEST", "domain", "a field this worker does not know", {}),
        kind: "error",
      };
      clients[id] = client;
      harness.directory.add(id, client);
      connectWorker(
        harness.workers,
        id,
        options.runtimes?.[id] === undefined
          ? {}
          : { downloadsTimeoutMs: 600_000, runtimes: options.runtimes[id] },
      );
    }
    return { ...harness, clients };
  }

  it("goes on to another worker or waits with the reason worker-too-old, and ends only when a current worker refuses or the caller will not wait", async () => {
    const waiting = fleetOf({ wrk_a: OLDER_VERSION });
    const outcome = waiting.coordinator.request(REQUEST, requestOptions());
    const state = promiseState(outcome);
    outcome.catch(() => undefined);
    await tick();
    expect(state.state).toBe("pending");
    expect(waiting.coordinator.waitingRequests()[0]).toMatchObject({
      workers: [{ reason: "worker-too-old", workerId: "wrk_a" }],
    });

    waiting.clients["wrk_a"]!.protocolVersion = PROTOCOL_VERSION_RANGE.max;
    waiting.clients["wrk_a"]!.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    connectWorker(waiting.workers, "wrk_a");
    await tick();
    expect(state.state).toBe("fulfilled");
    await expect(outcome).resolves.toBeDefined();

    const mixed = fleetOf({ wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max });
    mixed.clients["wrk_b"]!.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    const mixedOutcome = mixed.coordinator.request(REQUEST, requestOptions());
    const mixedState = promiseState(mixedOutcome);
    mixedOutcome.catch(() => undefined);
    await tick();
    expect(mixedState.state).toBe("fulfilled");
    const granted = await mixedOutcome;
    expect(granted.lease.id).toBeDefined();
    expect(
      mixed.clients["wrk_b"]!.calls.filter((call) => call.startsWith("lease.request")),
    ).toHaveLength(1);

    const noWait = fleetOf({ wrk_a: OLDER_VERSION });
    const noWaitOutcome = noWait.coordinator.request(REQUEST, requestOptions({ noWait: true }));
    const noWaitState = promiseState(noWaitOutcome);
    noWaitOutcome.catch(() => undefined);
    await tick();
    expect(noWaitState.state).toBe("rejected");
    await expect(noWaitOutcome).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      noWait.eventBus.replay().find((event) => event.event === "lease.rejected")?.payload,
    ).toMatchObject({ reason: "worker-failed" });

    const current = fleetOf({ wrk_a: PROTOCOL_VERSION_RANGE.max });
    const currentOutcome = current.coordinator.request(REQUEST, requestOptions());
    const currentState = promiseState(currentOutcome);
    currentOutcome.catch(() => undefined);
    await tick();
    expect(currentState.state).toBe("rejected");
    await expect(currentOutcome).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("installs the missing runtime on a current worker while an older worker that refused the request is left out", async () => {
    const { clients, coordinator, directory, workers } = fleetOf(
      { wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max },
      { runtimes: { wrk_a: ["26.0", "16.4"], wrk_b: ["26.0"] } },
    );
    const installs: string[] = [];
    clients["wrk_b"]!.installComponentHandler = async (input) => {
      installs.push(input.version);
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, { downloadsTimeoutMs: 600_000, runtimes: ["26.0", "16.4"] });
    clients["wrk_b"]!.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });

    const outcome = coordinator.request(
      { ...REQUEST, osVersion: "16.4" },
      requestOptions({ allowDownload: true }),
    );
    outcome.catch(() => undefined);
    await tick();

    expect(installs).toEqual(["16.4"]);
    await expect(outcome).resolves.toBeDefined();
  });

  it.each([
    {
      name: "no current worker may download",
      current: {},
      install: async (): Promise<never> => {
        throw new Error("a worker that may not download is never asked");
      },
    },
    {
      name: "the install on the only current worker fails",
      current: { downloadsTimeoutMs: 600_000 },
      install: async (): Promise<never> => {
        throw new SimlockError("INTERNAL", "domain", "disk full", {});
      },
    },
  ])(
    "waits for the older worker to update instead of ending RUNTIME_MISSING when $name",
    async ({ current, install }) => {
      const { clients, coordinator, directory, workers } = fleetOf(
        { wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max },
        { runtimes: { wrk_a: ["26.0", "16.4"], wrk_b: ["26.0"] } },
      );
      connectWorker(workers, "wrk_b", { ...current, runtimes: ["26.0"] });
      clients["wrk_b"]!.installComponentHandler = install;
      directory.onRefresh = (workerId) =>
        connectWorker(workers, workerId, {
          downloadsTimeoutMs: 600_000,
          runtimes: workerId === "wrk_a" ? ["26.0", "16.4"] : ["26.0"],
        });

      const outcome = coordinator.request(
        { ...REQUEST, osVersion: "16.4" },
        requestOptions({ allowDownload: true }),
      );
      const state = promiseState(outcome);
      outcome.catch(() => undefined);
      await tick(200);
      expect(state.state).toBe("pending");
    },
  );

  it("asks a current worker that joins after the only current worker's install failed, while it waits for the older worker", async () => {
    const { clients, coordinator, directory, workers } = fleetOf(
      { wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max },
      { runtimes: { wrk_a: ["26.0", "16.4"], wrk_b: ["26.0"] } },
    );
    clients["wrk_b"]!.installComponentHandler = async () => {
      throw new SimlockError("INTERNAL", "domain", "disk full", {});
    };
    const joined = new ScriptedWorkerClient();
    const installs: string[] = [];
    joined.installComponentHandler = async (input) => {
      installs.push(input.version);
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    joined.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    directory.add("wrk_c", joined);
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: 600_000,
        runtimes: workerId === "wrk_b" ? ["26.0"] : ["26.0", "16.4"],
      });

    const outcome = coordinator.request(
      { ...REQUEST, osVersion: "16.4" },
      requestOptions({ allowDownload: true }),
    );
    const state = promiseState(outcome);
    outcome.catch(() => undefined);
    await tick(200);
    expect(state.state).toBe("pending");
    expect(installs).toEqual([]);

    connectWorker(workers, "wrk_c", { downloadsTimeoutMs: 600_000, runtimes: ["26.0"] });
    await tick(200);
    expect(installs).toEqual(["16.4"]);
    await expect(outcome).resolves.toBeDefined();
  });

  it("never asks to install on an older worker that refused the request as bad after the install ran out of workers", async () => {
    const { clients, coordinator, directory, workers } = fleetOf(
      { wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max },
      { runtimes: { wrk_a: ["26.0", "16.4"], wrk_b: ["26.0"] } },
    );
    clients["wrk_b"]!.installComponentHandler = async () => {
      throw new SimlockError("INTERNAL", "domain", "disk full", {});
    };
    const joined = new ScriptedWorkerClient();
    joined.protocolVersion = OLDER_VERSION;
    joined.requestLeaseDefault = {
      error: new SimlockError("BAD_REQUEST", "domain", "a field this worker does not know", {}),
      kind: "error",
    };
    const installs: string[] = [];
    joined.installComponentHandler = async (input) => {
      installs.push(input.version);
      throw new SimlockError("INTERNAL", "domain", "must not be asked", {});
    };
    directory.add("wrk_d", joined);
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: 600_000,
        runtimes: workerId === "wrk_b" ? ["26.0"] : ["26.0", "16.4"],
      });

    const outcome = coordinator.request(
      { ...REQUEST, osVersion: "16.4" },
      requestOptions({ allowDownload: true }),
    );
    const state = promiseState(outcome);
    outcome.catch(() => undefined);
    await tick(200);
    connectWorker(workers, "wrk_d", { downloadsTimeoutMs: 600_000, runtimes: ["26.0", "16.4"] });
    await tick(200);
    expect(joined.calls.filter((call) => call.startsWith("lease.request"))).toHaveLength(1);
    expect(installs).toEqual([]);
    expect(state.state).toBe("pending");
  });

  it("waits for the older worker to update when the install finished on it before it refused the request as bad", async () => {
    const { clients, coordinator, directory, workers } = fleetOf(
      { wrk_a: OLDER_VERSION, wrk_b: PROTOCOL_VERSION_RANGE.max },
      { runtimes: { wrk_a: ["26.0"], wrk_b: ["26.0"] } },
    );
    connectWorker(workers, "wrk_b", { runtimes: ["26.0"] });
    clients["wrk_a"]!.installComponentHandler = async (input) => ({
      component: input.version,
      outcome: "installed",
      platform: input.platform,
      version: input.version,
    });
    directory.onRefresh = (workerId) =>
      connectWorker(
        workers,
        workerId,
        workerId === "wrk_a"
          ? { downloadsTimeoutMs: 600_000, runtimes: ["26.0", "16.4"] }
          : { runtimes: ["26.0"] },
      );

    const outcome = coordinator.request(
      { ...REQUEST, osVersion: "16.4" },
      requestOptions({ allowDownload: true }),
    );
    const state = promiseState(outcome);
    outcome.catch(() => undefined);
    await tick(200);
    expect(clients["wrk_a"]!.calls.filter((call) => call.startsWith("lease.request"))).toHaveLength(
      1,
    );
    expect(state.state).toBe("pending");
  });
});
