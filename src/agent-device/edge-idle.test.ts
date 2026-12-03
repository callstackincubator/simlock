import { describe, expect, it } from "vitest";
import { advance } from "./test-edge.js";
import { adminSession, command, granted, hex, setUp, type Rig } from "./test-support.js";

const MINUTE = 60_000;
const idleLimitMs = 30 * MINUTE;

async function idleDeadline(rig: Rig, n: number): Promise<number | undefined> {
  const { lease } = (await rig.daemon.dispatch("lease.get", { leaseId: hex(n) }, adminSession)) as {
    lease: { idleDeadline?: number };
  };
  return lease.idleDeadline;
}

describe("agent-device commands and the worker's idle clock", () => {
  it("an agent-device command restarts the idle clock", async () => {
    const rig = await setUp();
    await granted(rig, 1, { ttlMs: idleLimitMs });

    await advance(rig, 20 * MINUTE, MINUTE);
    await command(rig, "snapshot", 1);

    expect(await idleDeadline(rig, 1)).toBe(rig.clock.now() + idleLimitMs);
  });
});
