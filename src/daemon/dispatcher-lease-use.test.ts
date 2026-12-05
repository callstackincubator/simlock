import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/index.js";
import { FakeDriver } from "../core/testing.js";
import { PassthroughRefusedError, UnknownLeaseError } from "../core/index.js";
import { ScriptedProcessRunner } from "../ports/index.js";
import type { ModuleInputs } from "../modules/index.js";
import { buildDispatcher, flush, session } from "./test-dispatcher.js";

const MINUTE = 60_000;
const gibibyte = 1024 ** 3;
const IDLE_LIMIT = 30 * MINUTE;
const command = { args: ["--set", "/root", "list", "devices"], command: "simctl" };
const agent = session({ principal: "tok_agent" });
const operator = session({ principal: "tok_operator", role: "admin" });

const inputs: ModuleInputs = {
  leaseInput: () =>
    Promise.resolve({ input: { send: () => Promise.resolve() }, release: () => {} }),
} as unknown as ModuleInputs;

describe("Dispatcher: use of a lease's device", () => {
  async function leased(
    runner: ScriptedProcessRunner,
    execTimeoutMs = 30_000,
    idleAfterMs: number | undefined = IDLE_LIMIT,
    useConfigDefault = false,
  ) {
    const built = await buildDispatcher({
      exec: { timeoutMs: execTimeoutMs },
      inputs,
      lease: {
        defaultTtlMs: 120 * MINUTE,
        ...(useConfigDefault ? {} : { idleAfterMs }),
        maxTtlMs: 240 * MINUTE,
      },
      passthroughTool: "simctl",
      processRunner: runner,
    });
    const grant = await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      agent,
    );
    const leaseId = (grant as { lease: { id: string } }).lease.id;
    const alive = () => built.registry.snapshot.leases.length === 1;
    const advance = async (ms: number) => {
      built.clock.advance(ms);
      await flush();
    };
    const exec = (args: readonly string[] = ["list", "devices"]) =>
      built.dispatcher.dispatch("device.exec", { args, leaseId, tool: "simctl" }, agent);
    const records = async () => {
      const [get, list, listed, status, renewed] = await Promise.all([
        built.dispatcher.dispatch("lease.get", { leaseId }, agent),
        built.dispatcher.dispatch("lease.list", {}, agent),
        built.dispatcher.dispatch("list.get", { kind: "leases" }, operator),
        built.dispatcher.dispatch("status.get", {}, agent),
        built.dispatcher.dispatch("lease.renew", { leaseId }, agent),
      ]);
      return [
        (get as { lease: object }).lease,
        (list as { leases: object[] }).leases[0],
        (listed as object[])[0],
        (status as { leases: object[] }).leases[0],
        renewed,
      ];
    };
    return {
      advance,
      alive,
      dispatcher: built.dispatcher,
      exec,
      granted: (grant as { lease: object }).lease,
      leaseId,
      records,
    };
  }

  it("device.exec and device.rotate restart the idle clock", async () => {
    const runner = new ScriptedProcessRunner([
      { match: command, result: { code: 0, stderr: "", stdout: "" } },
    ]);
    const { advance, alive, exec } = await leased(runner);

    await advance(20 * MINUTE);
    await exec();
    await advance(IDLE_LIMIT - 1);
    expect(alive()).toBe(true);
    await advance(1);
    expect(alive()).toBe(false);

    const rotating = await leased(runner);
    await rotating.advance(20 * MINUTE);
    await rotating.dispatcher.dispatch(
      "device.rotate",
      { leaseId: rotating.leaseId, orientation: "landscape_left" },
      agent,
    );
    await rotating.advance(IDLE_LIMIT - 1);
    expect(rotating.alive()).toBe(true);
    await rotating.advance(1);
    expect(rotating.alive()).toBe(false);

    const running = await leased(
      new ScriptedProcessRunner([{ hangs: true, match: command }]),
      35 * MINUTE,
    );
    await running.advance(10 * MINUTE);
    const pending = running.exec().catch((error: unknown) => error);
    await running.advance(0);
    await running.advance(30 * MINUTE);
    expect(running.alive()).toBe(true);
    await running.advance(5 * MINUTE);
    await expect(pending).resolves.toMatchObject({ code: "EXEC_TIMEOUT" });
    await running.advance(IDLE_LIMIT - 1);
    expect(running.alive()).toBe(true);
    await running.advance(1);
    expect(running.alive()).toBe(false);

    const refusing = await leased(runner);
    await refusing.advance(20 * MINUTE);
    await expect(refusing.exec(["delete", "x"])).rejects.toBeInstanceOf(PassthroughRefusedError);
    await refusing.advance(10 * MINUTE);
    expect(refusing.alive()).toBe(false);

    await expect(
      refusing.dispatcher.dispatch(
        "device.exec",
        { args: [], leaseId: "lease_none", tool: "simctl" },
        agent,
      ),
    ).rejects.toBeInstanceOf(UnknownLeaseError);
  });

  it("grants a lease with no idleDeadline and never ends it unused when no lease.idleAfterMs is configured", async () => {
    const { advance, alive, granted } = await leased(
      new ScriptedProcessRunner([]),
      30_000,
      undefined,
      true,
    );

    expect(granted).not.toHaveProperty("idleDeadline");
    await advance(60 * MINUTE);
    expect(alive()).toBe(true);
  });

  it("answers every lease record with when the device was last used, when the idle clock ends the lease, and whether a command holds it", async () => {
    const start = 1_000;
    const runner = new ScriptedProcessRunner([
      { match: command, result: { code: 0, stderr: "", stdout: "" } },
    ]);
    const { advance, exec, granted, records } = await leased(runner);

    const shown = (record: object | undefined) => {
      const { idleDeadline, inUse, lastUsedAt } = record as Record<string, unknown>;
      return { idleDeadline, inUse, lastUsedAt };
    };
    expect(shown(granted)).toEqual({ idleDeadline: start + IDLE_LIMIT });
    await advance(10 * MINUTE);
    for (const record of await records()) {
      expect(shown(record)).toEqual({ idleDeadline: start + IDLE_LIMIT });
    }

    await exec();
    for (const record of await records()) {
      expect(shown(record)).toEqual({
        idleDeadline: start + 10 * MINUTE + IDLE_LIMIT,
        lastUsedAt: start + 10 * MINUTE,
      });
    }

    const running = await leased(new ScriptedProcessRunner([{ hangs: true, match: command }]));
    void running.exec().catch(() => undefined);
    await running.advance(0);
    for (const record of await running.records()) {
      expect(shown(record)).toEqual({ inUse: true });
    }

    const off = await leased(
      new ScriptedProcessRunner([{ match: command, result: { code: 0, stderr: "", stdout: "" } }]),
      30_000,
      0,
    );
    await off.exec();
    for (const record of await off.records()) {
      expect(shown(record)).toEqual({ lastUsedAt: start });
    }
    const offRunning = await leased(
      new ScriptedProcessRunner([{ hangs: true, match: command }]),
      30_000,
      0,
    );
    void offRunning.exec().catch(() => undefined);
    await offRunning.advance(0);
    for (const record of await offRunning.records()) expect(shown(record)).toEqual({});
  });
  it("a local passthrough holds the requester's leases until the connection closes, and holds none for a connection already closed, nor another principal's lease of the same requester id", async () => {
    const runner = new ScriptedProcessRunner([]);
    const built = await buildDispatcher({
      capacity: {
        config: {
          limits: {
            android: { maxDevices: 1, maxRunning: 1 },
            ios: { maxDevices: 3, maxRunning: 3 },
            maxRunning: 4,
          },
          ramBudget: { androidBytesPerDevice: 4 * gibibyte, iosBytesPerDevice: gibibyte },
        },
        strategy: "resource",
      },
      extraDrivers: [
        new FakeDriver({
          availableOsVersions: ["34"],
          clock: new FakeClock(1_000),
          platform: "android",
        }),
      ],
      inputs,
      lease: {
        defaultTtlMs: 120 * MINUTE,
        idleAfterMs: IDLE_LIMIT,
        maxPerRequester: 3,
        maxTtlMs: 240 * MINUTE,
      },
      passthroughTool: "simctl",
      processRunner: runner,
    });
    const { dispatcher } = built;
    const lease = async (requesterId: string, platform: "android" | "ios") => {
      const granted = await dispatcher.dispatch(
        "lease.request",
        platform === "ios"
          ? { model: "iPhone 17 Pro", osVersion: "26.5", platform, requesterId }
          : { model: "Pixel 8", osVersion: "34", platform, requesterId },
        agent,
      );
      return (granted as { lease: { id: string } }).lease.id;
    };
    const aliveIds = () => built.registry.snapshot.leases.map((held) => held.id);
    const advance = async (ms: number) => {
      built.clock.advance(ms);
      await flush();
    };
    const pass = (
      connection: AbortController,
      input: { readonly args?: readonly string[]; readonly requesterId?: string },
    ) =>
      dispatcher.dispatch(
        "driver.passthrough",
        { args: ["list", "devices"], tool: "simctl", ...input },
        { ...agent, connectionClosed: connection.signal },
      );

    const ios = await lease("agent-a", "ios");
    const android = await lease("agent-a", "android");
    await lease("agent-b", "ios");
    const otherOwner = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios", requesterId: "agent-a" },
      operator,
    );
    const operators = (otherOwner as { lease: { id: string } }).lease.id;
    const connection = new AbortController();
    await pass(connection, { requesterId: "agent-a" });

    await advance(45 * MINUTE);
    expect(aliveIds()).toEqual([ios, android]);
    expect(aliveIds()).not.toContain(operators);

    connection.abort();
    await advance(IDLE_LIMIT - 1);
    expect(aliveIds()).toEqual([ios, android]);
    await advance(1);
    expect(aliveIds()).toEqual([]);

    const unnamed = await lease("agent-c", "ios");
    const unnamedConnection = new AbortController();
    await pass(unnamedConnection, {});
    await advance(IDLE_LIMIT);
    expect(aliveIds()).not.toContain(unnamed);

    const refused = await lease("agent-d", "ios");
    await expect(
      pass(new AbortController(), { args: ["delete", "x"], requesterId: "agent-d" }),
    ).rejects.toBeInstanceOf(PassthroughRefusedError);
    await advance(IDLE_LIMIT);
    expect(aliveIds()).not.toContain(refused);

    const closedFirst = await lease("agent-e", "ios");
    const alreadyClosed = new AbortController();
    alreadyClosed.abort();
    await pass(alreadyClosed, { requesterId: "agent-e" });
    await advance(IDLE_LIMIT);
    expect(aliveIds()).not.toContain(closedFirst);

    await expect(pass(new AbortController(), { requesterId: "bad\u0001id" })).rejects.toMatchObject(
      { code: "BAD_REQUEST" },
    );
  });
});
