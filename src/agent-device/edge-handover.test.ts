import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import {
  allocateParams,
  allocatesReceived,
  envelopeOf,
  hex,
  leases,
  principals,
  receivedAllocate,
  rpc,
  sessionFor,
  setUp,
  type Rig,
} from "./test-support.js";

// why: the owner leases a device and hands it over; the agent only ever holds the secret.
async function handedOver(rig: Rig) {
  const owner = sessionFor(principals.one);
  const grant = await rig.daemon.dispatch(
    "lease.request",
    { model: "iPhone 16", platform: "ios", requesterId: "coordinator" },
    owner,
  );
  const { secret } = await rig.daemon.dispatch(
    "lease.handover",
    { leaseId: grant.lease.id },
    owner,
  );
  return { grant, secret };
}

describe("the agent-device front under a handover credential", () => {
  it("B10: open attaches agent-device on the handed-over lease's device, leases nothing and keeps the platform, backend and retainOnClose", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    const { platform: _named, ...unnamed } = allocateParams(1, { retainOnClose: true });

    const answer = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", unnamed, { token: secret }),
    );

    expect(answer.result).toMatchObject({ ok: true });
    expect(await leases(rig)).toHaveLength(1);
    expect(receivedAllocate(rig, 1)).toMatchObject({
      [addressField("ios")]: grant.device.address,
      backend: "ios-instance",
      leaseId: hex(1),
      platform: "ios",
      retainOnClose: true,
    });
    expect(allocatesReceived(rig)).toHaveLength(1);
  });
});
