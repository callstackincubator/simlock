import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import {
  allocateParams,
  allocatesReceived,
  notAvailable,
  refusal,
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
  it("B10: open attaches agent-device on the handed-over lease's device and leases nothing; where agent-device is off the open is the front's not-available reply, and a second open while attached is refused", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);

    const answer = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(1), { token: secret }),
    );

    expect(answer.result).toMatchObject({ ok: true });
    expect(await leases(rig)).toHaveLength(1);
    expect(receivedAllocate(rig, 1)).toMatchObject({
      [addressField("ios")]: grant.device.address,
      leaseId: hex(1),
    });

    const second = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(2), { token: secret }),
    );
    expect(second.error).toMatchObject(
      refusal(`refused: lease ${grant.lease.id} is already open in agent-device; close it first`),
    );
    expect(allocatesReceived(rig)).toHaveLength(1);

    const off = await setUp();
    const away = await handedOver(off);
    off.fake.setUnavailable("agent-device is off");
    const unavailable = await envelopeOf(
      await rpc(off, "agent_device.lease.allocate", allocateParams(1), { token: away.secret }),
    );
    expect(unavailable.error).toMatchObject(
      refusal(`${notAvailable}agent-device is off`, "COMMAND_FAILED"),
    );
    expect(await leases(off)).toHaveLength(1);
  });
});
