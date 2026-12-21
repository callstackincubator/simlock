import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { tokenIdentity } from "../../auth/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import { NoopLogger } from "../../ports/logging/index.js";
import { AttachedMap } from "./attached-map.js";
import type { FrontContext } from "./context.js";
import { createFront } from "./front.js";
import { FrontMap } from "./front-map.js";
import { Renewals } from "./renewals.js";

const LEASE_ID = "00000000000000000000000000000001";

async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let round = 0; round < 4; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
}

function commandRequest(command = "snapshot"): Request {
  return new Request("http://simlock.test/v1/agent-device/rpc", {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "agent_device.command",
      params: { command, meta: { leaseId: LEASE_ID } },
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
    signal: new AbortController().signal,
  });
}

function frontWith(forward: () => Promise<Response>): {
  readonly clock: FakeClock;
  readonly context: FrontContext;
  readonly handle: ReturnType<typeof createFront>["handle"];
} {
  const clock = new FakeClock(1_000);
  const identity = tokenIdentity("tok_a");
  const map = new FrontMap(clock);
  map.add(LEASE_ID, {
    address: "udid-1",
    deadline: 60_000,
    identity,
    model: "iPhone 16",
    platform: "ios",
    ttlMs: 60_000,
  });
  const context: FrontContext = {
    attached: new AttachedMap(),
    clock,
    dispatch: () => Promise.resolve({ leases: [] }) as never,
    link: {
      forward,
      readsLeaseHeader: false,
      status: () => Promise.resolve({ platforms: ["ios"], state: "running" as const }),
    },
    logger: new NoopLogger(),
    map,
    maxRunMs: 60_000,
    readError: () => ({ code: "INTERNAL", message: "error" }),
    renewals: new Renewals(clock),
    sessionOf: () => ({}) as never,
  };
  return { clock, context, handle: createFront(context).handle };
}

describe("createFront runCommand cleanup", () => {
  it("lets every command Request be collected once its response finishes, is cancelled, or fails, even while its AbortSignal stays referenced", async () => {
    const identity = tokenIdentity("tok_a");
    let mode: "ok" | "unavailable" | "close-throw" = "ok";
    const { clock, context, handle } = frontWith(() => {
      if (mode === "unavailable") return Promise.reject(new Error("boom"));
      if (mode === "close-throw") {
        return Promise.resolve({
          clone: () => ({ text: () => Promise.reject(new Error("clone failed")) }),
          headers: new Headers(),
          status: 200,
        } as unknown as Response);
      }
      return Promise.resolve(
        Response.json({ id: 1, jsonrpc: "2.0", result: { data: {}, ok: true } }),
      );
    });
    const refs: WeakRef<Request>[] = [];
    // why: holding every signal mimics a Node request finalizer keeping `request.signal` alive until the carried Request is collected.
    const signals: AbortSignal[] = [];

    const run = async (command: string, fn: (request: Request) => Promise<void>) => {
      const request = commandRequest(command);
      refs.push(new WeakRef(request));
      signals.push(request.signal);
      await fn(request);
    };

    try {
      await run("snapshot", async (request) => {
        const response = await handle(request, identity);
        await response.arrayBuffer();
      });

      await run("snapshot", async (request) => {
        const response = await handle(request, identity);
        await response.body?.cancel();
      });

      mode = "unavailable";
      await run("snapshot", async (request) => {
        const response = await handle(request, identity);
        expect(response.status).toBe(503);
        await response.arrayBuffer();
      });

      mode = "close-throw";
      await run("close", async (request) => {
        await expect(handle(request, identity)).rejects.toThrow("clone failed");
      });

      await collectGarbage();

      expect(refs.map((ref) => ref.deref() === undefined)).toEqual([true, true, true, true]);
      expect(signals).toHaveLength(4);
      // why: every renewal hold ended across all four exit paths, including the throw inside `answerLostLease`.
      expect(clock.pendingTimerCount).toBe(0);
    } finally {
      context.renewals.dispose();
    }
  });
});
