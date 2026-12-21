import { describe, expect, it } from "vitest";
import {
  adminSession,
  advance,
  command,
  first,
  grantedOnGateway,
  envelopeOf,
  setUp,
  untilRedialed,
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
    const rig = await setUp({ idleAfterMs: idleLimitMs, workers: [{ label: "w1" }] });
    await grantedOnGateway(rig, 1, { ttlMs: idleLimitMs });

    await advance(rig, 20 * MINUTE, MINUTE);
    // why: 20 minutes of fake time can cut the gateway's link to the worker on a slow runner, and a command sent before the link is back is answered "try again" without reaching the worker, so it counts as no use.
    await untilRedialed(rig, first(rig));
    // why: the command counts as use until its reply body is read; an unread body leaves the use open on a slow runner.
    const answer = await envelopeOf(await command(rig, "snapshot", 1));

    expect(answer.error).toBeUndefined();
    expect(first(rig).fake.rpcRequests("agent_device.command")).toHaveLength(1);
    expect(await idleDeadline(first(rig), 1)).toBe(rig.clock.now() + idleLimitMs);
  });
});
