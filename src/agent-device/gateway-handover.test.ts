import { describe, expect, it } from "vitest";

import {
  allocate,
  allocatesReceived,
  command,
  envelopeOf,
  first,
  fleetLeases,
  heartbeat,
  hex,
  principals,
  restarted,
  sessionFor,
  setUp,
  workerLeases,
  type Rig,
} from "./test-gateway.js";

// why: the tenant spells each part with `_<hex>_` for a character agent-device refuses, and joins the parts with dots.
const part = (value: string): string =>
  value.replace(/[^A-Za-z0-9-]/gu, (char) => `_${char.codePointAt(0)?.toString(16)}_`);

async function handedOver(rig: Rig) {
  const owner = sessionFor(principals.one);
  const grant = await rig.gateway.dispatch(
    "lease.request",
    { platform: "ios", requesterId: "coordinator", requires: ["agent-device"] },
    owner,
  );
  const { secret } = await rig.gateway.dispatch(
    "lease.handover",
    { leaseId: grant.lease.id },
    owner,
  );
  return { l1: grant.lease.id as string, owner, secret };
}

describe(
  "the agent-device front under a handover credential, through a gateway",
  { timeout: 90_000 },
  () => {
    it("B10 to B12: open attaches on the handed-over lease's worker and leases nothing, its calls reach that worker with the lease's tenant, and the owner's release ends agent-device's lease by its own id and the secret with it", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { l1, owner, secret } = await handedOver(rig);
      const agent = { token: secret };
      const instance = (await workerLeases(member))[0]?.requesterId.split(":")[1] ?? "";
      const tenant = ["gw", instance, principals.one, l1].map(part).join(".");

      const opened = await envelopeOf(await allocate(rig, 1, {}, agent));
      await command(rig, "snapshot", 1, agent);

      expect(opened.result).toMatchObject({ ok: true });
      expect(await fleetLeases(rig)).toHaveLength(1);
      expect(allocatesReceived(member, 1)).toHaveLength(1);
      expect(
        member.fake
          .rpcRequests("agent_device.command")
          .filter((request) => request.params?.["command"] === "snapshot")
          .map((request) => request.tenant),
      ).toEqual([tenant]);

      await rig.gateway.dispatch("lease.release", { leaseId: l1 }, owner);
      await expect.poll(() => member.fake.rpcRequests("agent_device.lease.release").length).toBe(1);
      expect(member.fake.rpcRequests("agent_device.lease.release")[0]).toMatchObject({
        params: { leaseId: hex(1) },
        tenant,
      });
      expect((await heartbeat(rig, 1, {}, agent)).status).toBe(401);
    });

    it("B13: after a gateway restart an open attaches again and releases the worker's earlier agent-device lease first", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { secret } = await handedOver(rig);
      const agent = { token: secret };
      await allocate(rig, 1, {}, agent);

      await restarted(rig, member, 1);
      const reopened = await envelopeOf(await allocate(rig, 2, {}, agent));

      expect(reopened.result).toMatchObject({ ok: true });
      expect(
        member.fake
          .rpcRequests("agent_device.lease.release")
          .map((request) => request.params?.["leaseId"]),
      ).toEqual([hex(1)]);
      expect(allocatesReceived(member, 2)).toHaveLength(1);
    });
  },
);
