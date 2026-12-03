import { describe, expect, it } from "vitest";
import { advance, heartbeat, runningCommand } from "./test-edge.js";
import { adminSession, command, granted, hex, setUp, type Rig } from "./test-support.js";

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
    const rig = await setUp();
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
