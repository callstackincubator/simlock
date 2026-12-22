import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { tokenIdentity } from "../../auth/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import { NoopLogger } from "../../ports/logging/index.js";
import { markUnreachableAnswer } from "../shared/replies.js";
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

function commandRequest(command: string): Request {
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

const answer = (): Response =>
  Response.json({ id: 1, jsonrpc: "2.0", result: { data: {}, ok: true } });

function brokenAnswer(): Response {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new TextEncoder().encode("{"));
        else controller.error(new Error("stream broke"));
      },
    }),
  );
}

// why: defined, not assigned: @hono/node-server, once any file in this worker starts a server, swaps in a `Response` whose `clone` cannot be written.
const unreadableAnswer = (): Response =>
  Object.defineProperty(answer(), "clone", {
    value: () => ({ text: () => Promise.reject(new Error("clone failed")) }),
  });

interface CommandEnd {
  readonly command: string;
  readonly ends: string;
  readonly finish: (reply: Promise<Response>) => Promise<unknown>;
  readonly forward: () => Promise<Response>;
}

const commandEnds: readonly CommandEnd[] = [
  {
    command: "snapshot",
    ends: "its body is read to the end",
    finish: async (reply) => (await reply).arrayBuffer(),
    forward: () => Promise.resolve(answer()),
  },
  {
    command: "snapshot",
    ends: "its answer has no body",
    finish: async (reply) => expect((await reply).status).toBe(204),
    forward: () => Promise.resolve(new Response(null, { status: 204 })),
  },
  {
    command: "snapshot",
    ends: "the caller cancels its body",
    finish: async (reply) => (await reply).body?.cancel(),
    forward: () => Promise.resolve(answer()),
  },
  {
    command: "snapshot",
    ends: "its body breaks midway",
    finish: async (reply) => {
      const response = await reply;
      // why: `expect(...).rejects` on this read keeps the Request reachable, and the row would fail on its own matcher.
      const failed = await response.text().then(
        () => "read to the end",
        (error: unknown) => String(error),
      );
      expect(failed).toContain("stream broke");
    },
    forward: () => Promise.resolve(brokenAnswer()),
  },
  {
    command: "snapshot",
    ends: "its worker is unreachable, the body left unread",
    finish: async (reply) => expect((await reply).status).toBe(503),
    forward: () => Promise.resolve(markUnreachableAnswer(new Response("{}", { status: 503 }))),
  },
  {
    command: "close",
    ends: "reading its answer throws",
    finish: (reply) => expect(reply).rejects.toThrow("clone failed"),
    forward: () => Promise.resolve(unreadableAnswer()),
  },
];

// why: an ordering the surface cannot force (testing rule 6): over HTTP nothing outside can keep one command's signal alive, break its answer midway or make reading it throw, and then ask whether that command's Request is gone.
describe("a command on a lease", () => {
  it.each(commandEnds)(
    "lets its Request be collected and stops renewing the lease once $ends, while its signal stays referenced",
    async ({ command, finish, forward }) => {
      const { clock, context, handle } = frontWith(forward);
      // why: fetch's finalizer registry holds the signal in production; holding it here makes a listener left on it keep the Request.
      const signals: AbortSignal[] = [];
      const run = async (): Promise<WeakRef<Request>> => {
        const request = commandRequest(command);
        signals.push(request.signal);
        const reply = handle(request, tokenIdentity("tok_a"));
        await finish(reply);
        return new WeakRef(request);
      };
      try {
        const request = await run();
        await collectGarbage();

        expect(request.deref()).toBeUndefined();
        expect(signals[0]?.aborted).toBe(false);
        expect(clock.pendingTimerCount).toBe(0);
      } finally {
        context.renewals.dispose();
      }
    },
  );
});
