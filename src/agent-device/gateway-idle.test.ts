import { describe, expect, it } from "vitest";
import {
  adminSession,
  advance,
  command,
  first,
  grantedOnGateway,
  setUp,
  workerLeaseFor,
  type Member,
} from "./test-gateway.js";

const MINUTE = 60_000;
const idleLimitMs = 30 * MINUTE;

async function idleDeadline(member: Member, n: number): Promise<number | undefined> {
  const leaseId = (await workerLeaseFor(member, n)).id;
  const { lease } = (await (
    await member.daemon
  ).dispatch("lease.get", { leaseId }, adminSession)) as { lease: { idleDeadline?: number } };
  return lease.idleDeadline;
}

describe("agent-device commands relayed from a gateway and the worker's idle clock", () => {
  it("a relayed agent-device command restarts the worker's idle clock", async () => {
    const rig = await setUp({ workers: [{ label: "w1" }] });
    await grantedOnGateway(rig, 1, { ttlMs: idleLimitMs });

    await advance(rig, 20 * MINUTE, MINUTE);
    await command(rig, "snapshot", 1);

    expect(await idleDeadline(first(rig), 1)).toBe(rig.clock.now() + idleLimitMs);
  });
});
