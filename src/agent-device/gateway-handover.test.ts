import { describe, expect, it } from "vitest";

import {
  allocate,
  allocatesReceived,
  envelopeOf,
  first,
  fleetLeases,
  grantedDevice,
  hex,
  principals,
  sessionFor,
  setUp,
  type Rig,
} from "./test-gateway.js";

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
    it("B10: open attaches agent-device on the handed-over lease's worker and leases nothing", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { secret } = await handedOver(rig);

      const opened = await envelopeOf(await allocate(rig, 1, {}, { token: secret }));

      expect(opened.result).toMatchObject({ ok: true });
      expect(await fleetLeases(rig)).toHaveLength(1);
      expect(allocatesReceived(member, 1)).toHaveLength(1);
      expect((await grantedDevice(member)).address).toBe(member.fake.leases.get(hex(1))?.address);
    });
  },
);
