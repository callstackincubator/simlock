import { describe, expect, it } from "vitest";
import { PassthroughRefusedError, UnknownLeaseError } from "../core/index.js";
import { ScriptedProcessRunner } from "../ports/index.js";
import type { ModuleInputs } from "../modules/index.js";
import { buildDispatcher, flush, session } from "./test-dispatcher.js";

const MINUTE = 60_000;
const IDLE_LIMIT = 30 * MINUTE;
const command = { args: ["--set", "/root", "list", "devices"], command: "simctl" };
const agent = session({ principal: "tok_agent" });

const inputs: ModuleInputs = {
  leaseInput: () =>
    Promise.resolve({ input: { send: () => Promise.resolve() }, release: () => {} }),
} as unknown as ModuleInputs;

describe("Dispatcher: use of a lease's device", () => {
  async function leased(runner: ScriptedProcessRunner, execTimeoutMs = 30_000) {
    const built = await buildDispatcher({
      exec: { timeoutMs: execTimeoutMs },
      inputs,
      lease: { defaultTtlMs: 120 * MINUTE, idleAfterMs: IDLE_LIMIT, maxTtlMs: 240 * MINUTE },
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
    return { advance, alive, dispatcher: built.dispatcher, exec, leaseId };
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
});
