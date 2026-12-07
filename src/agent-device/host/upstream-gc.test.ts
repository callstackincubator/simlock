import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import { promiseState } from "../../test-support/promise-state.js";
import { sendRpc } from "./lease-end.js";
import { SupervisorAgentDeviceUpstream } from "./upstream.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

// why: an agent-device daemon that takes a call and never answers it.
async function silentDaemon(): Promise<{ readonly baseUrl: string; readonly calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((request) => {
    calls.push(request.url ?? "");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

// why: a full collection, with a timer turn between rounds so FinalizationRegistry callbacks run, as one can land at any moment on a loaded runner.
async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
}

// why: the two signals production hands `sendRpc`: the attach's step limit joined to its own abort (`attached-lease.ts` `#call`), and leasing's lease-end signal (`lease-end.ts` `#release`).
const signals = [
  {
    caller: "the attach's 10 s step limit",
    make: () => {
      const limit = new AbortController();
      const attach = new AbortController();
      return { abort: () => limit.abort(), signal: AbortSignal.any([limit.signal, attach.signal]) };
    },
  },
  {
    caller: "leasing's lease-end signal",
    make: () => {
      const leasing = new AbortController();
      return { abort: () => leasing.abort(), signal: leasing.signal };
    },
  },
];

// why: the claim spans `lease-end.ts` and the upstream through a real socket and a forced collection, which no module surface can force, and `host/` has no index.
describe("sendRpc through the production upstream's globalThis.fetch", () => {
  it.each(signals.flatMap((shape) => [false, true].map((collect) => ({ ...shape, collect }))))(
    "a call agent-device never answers ends when $caller aborts (garbage collection while it waits: $collect)",
    async ({ make, collect }) => {
      const daemon = await silentDaemon();
      const upstream = new SupervisorAgentDeviceUpstream({
        availability: () => ({
          baseUrl: daemon.baseUrl,
          generation: 1,
          leaseMaxTtlMs: 60_000,
          state: "running",
          token: "daemon-token",
        }),
      } as never);
      const { abort, signal } = make();
      const answer = sendRpc(upstream, "agent_device.lease.release", {}, "tenant", signal);
      const observed = promiseState(answer);
      await expect.poll(() => daemon.calls.length).toBe(1);
      expect(observed.state).toBe("pending");

      if (collect) await collectGarbage();
      abort();

      await expect.poll(() => observed.state, { timeout: 1_000 }).toBe("rejected");
    },
  );
});
