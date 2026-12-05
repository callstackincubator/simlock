import { describe, expect, it } from "vitest";
import { advance, heartbeat, runningCommand } from "./test-edge.js";
import {
  adminSession,
  command,
  envelopeOf,
  granted,
  hex,
  maxTtlMs,
  principals,
  sessionFor,
  setUp,
  type Rig,
} from "./test-support.js";

const MINUTE = 60_000;
const idleLimitMs = 30 * MINUTE;

async function leaseRecord(rig: Rig, n: number): Promise<{ idleDeadline?: number; inUse?: true }> {
  const { lease } = (await rig.daemon.dispatch("lease.get", { leaseId: hex(n) }, adminSession)) as {
    lease: { idleDeadline?: number; inUse?: true };
  };
  return lease;
}

describe("agent-device commands and the worker's idle clock", () => {
  it("an agent-device command restarts the idle clock and holds it while it runs; a heartbeat does neither", async () => {
    const rig = await setUp({ idleAfterMs: idleLimitMs });
    await granted(rig, 1, { ttlMs: idleLimitMs });
    const granted1 = rig.clock.now();

    await advance(rig, 20 * MINUTE, MINUTE);
    await heartbeat(rig, 1);
    expect((await leaseRecord(rig, 1)).idleDeadline).toBe(granted1 + idleLimitMs);

    await command(rig, "snapshot", 1);
    expect((await leaseRecord(rig, 1)).idleDeadline).toBe(rig.clock.now() + idleLimitMs);

    await advance(rig, 10 * MINUTE, MINUTE);
    const running = await runningCommand(rig, 1);
    await advance(rig, 35 * MINUTE, MINUTE);
    const streaming = await leaseRecord(rig, 1);
    expect(streaming.inUse).toBe(true);
    expect(streaming.idleDeadline).toBeUndefined();
    rig.fake.releaseCommand();
    await running.promise;
    await expect
      .poll(async () => (await leaseRecord(rig, 1)).idleDeadline)
      .toBe(rig.clock.now() + idleLimitMs);
  });
});

const idleMessage =
  "lease ended by simlock: its device was not used for the worker's idle limit; run disconnect, then open";

// why: the lease is renewed by heartbeats, which are not use, so only the idle clock can end it.
async function idleOut(rig: Rig, n: number): Promise<void> {
  await granted(rig, n, { ttlMs: idleLimitMs });
  for (let minutes = 0; minutes < 31; minutes += 10) {
    await advance(rig, 10 * MINUTE, MINUTE);
    await heartbeat(rig, n);
  }
}

type Ending = "idle" | "explicit" | "expired" | "idle, then lease.maxTtlMs";

async function endLease(rig: Rig, n: number, ending: Ending): Promise<void> {
  if (ending === "explicit") {
    await granted(rig, n);
    await rig.daemon.dispatch("lease.release", { leaseId: hex(n) }, sessionFor(principals.one));
  } else if (ending === "expired") {
    await granted(rig, n);
    await advance(rig, 3 * MINUTE, MINUTE);
  } else {
    await idleOut(rig, n);
    if (ending !== "idle") await advance(rig, maxTtlMs + 1_000, MINUTE);
  }
}

describe("an agent-device command on a lease that ended", () => {
  it.each([
    { ending: "idle", answers: "the idle message" },
    { ending: "explicit", answers: "agent-device" },
    { ending: "expired", answers: "agent-device" },
    { ending: "idle, then lease.maxTtlMs", answers: "agent-device" },
  ] as const)(
    "after an end of $ending, the lease's command is answered by $answers",
    async ({ ending, answers }) => {
      const rig = await setUp({ idleAfterMs: idleLimitMs });
      await endLease(rig, 1, ending);
      const before = rig.fake.rpcRequests("agent_device.command").length;

      const answer = await envelopeOf(await command(rig, "snapshot", 1));

      if (answers === "agent-device") {
        expect(rig.fake.rpcRequests("agent_device.command")).toHaveLength(before + 1);
        return;
      }
      expect(answer.result).toBeUndefined();
      expect(answer.error).toMatchObject({
        data: {
          code: "UNAUTHORIZED",
          details: { reason: "LEASE_ENDED_BY_HOST" },
          message: idleMessage,
          retriable: false,
        },
      });
      expect(rig.fake.rpcRequests("agent_device.command")).toHaveLength(before);
    },
  );
});
