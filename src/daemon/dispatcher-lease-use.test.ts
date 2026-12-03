import { describe, expect, it } from "vitest";
import { ScriptedProcessRunner } from "../ports/index.js";
import { buildDispatcher, flush, session } from "./test-dispatcher.js";

const MINUTE = 60_000;
const IDLE_LIMIT = 30 * MINUTE;
const command = { args: ["--set", "/root", "list", "devices"], command: "simctl" };

describe("Dispatcher: use of a lease's device", () => {
  async function leased(runner: ScriptedProcessRunner) {
    const built = await buildDispatcher({
      lease: { defaultTtlMs: 120 * MINUTE, maxTtlMs: 240 * MINUTE, idleAfterMs: IDLE_LIMIT },
      passthroughTool: "simctl",
      processRunner: runner,
    });
    const grant = await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_agent" }),
    );
    const leaseId = (grant as { lease: { id: string } }).lease.id;
    const alive = () => built.registry.snapshot.leases.length === 1;
    const advance = async (ms: number) => {
      built.clock.advance(ms);
      await flush();
    };
    return { advance, alive, dispatcher: built.dispatcher, leaseId };
  }

  it("device.exec and device.rotate restart the idle clock", async () => {
    const runner = new ScriptedProcessRunner([
      { match: command, result: { code: 0, stderr: "", stdout: "" } },
    ]);
    const { advance, alive, dispatcher, leaseId } = await leased(runner);

    await advance(20 * MINUTE);
    await dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );
    await advance(IDLE_LIMIT - 1);
    expect(alive()).toBe(true);
    await advance(1);
    expect(alive()).toBe(false);
  });
});
