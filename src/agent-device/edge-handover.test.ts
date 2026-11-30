import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import { track } from "./test-edge.js";
import {
  allocateParams,
  allocatesReceived,
  envelopeOf,
  hex,
  leases,
  notAvailable,
  principals,
  receivedAllocate,
  refusal,
  rpc,
  secrets,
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

async function handedOverLease(rig: Rig, leaseId: string): Promise<string> {
  const { secret } = await rig.daemon.dispatch(
    "lease.handover",
    { leaseId },
    sessionFor(principals.one),
  );
  return secret;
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

    const alreadyOpen = (id: string) =>
      refusal(`refused: lease ${id} is already open in agent-device; close it first`);
    const second = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(2), { token: secret }),
    );
    expect(second.error).toMatchObject(alreadyOpen(grant.lease.id));
    expect(allocatesReceived(rig)).toHaveLength(1);

    const racing = await setUp();
    const raced = await handedOver(racing);
    racing.fake.holdAllocate();
    const opening = track(
      rpc(racing, "agent_device.lease.allocate", allocateParams(1), { token: raced.secret }),
    );
    await expect.poll(() => allocatesReceived(racing, 1).length).toBe(1);
    const meanwhile = await envelopeOf(
      await rpc(racing, "agent_device.lease.allocate", allocateParams(2), { token: raced.secret }),
    );
    expect(meanwhile.error).toMatchObject(alreadyOpen(raced.grant.lease.id));
    racing.fake.letAllocateGo();
    expect((await envelopeOf(await opening.promise)).result).toMatchObject({ ok: true });
    expect(allocatesReceived(racing)).toHaveLength(1);

    const owned = await setUp();
    const own = await envelopeOf(
      await rpc(owned, "agent_device.lease.allocate", allocateParams(1), { token: secrets.one }),
    );
    expect(own.result).toMatchObject({ ok: true });
    const ownSecret = await handedOverLease(owned, hex(1));
    const attached = await envelopeOf(
      await rpc(owned, "agent_device.lease.allocate", allocateParams(2), { token: ownSecret }),
    );
    expect(attached.error).toMatchObject(alreadyOpen(hex(1)));
    expect(allocatesReceived(owned)).toHaveLength(1);

    const off = await setUp();
    const away = await handedOver(off);
    off.fake.setUnavailable("agent-device is off");
    const unavailable = await envelopeOf(
      await rpc(off, "agent_device.lease.allocate", allocateParams(1), { token: away.secret }),
    );
    expect(unavailable.error?.message).toBe(`${notAvailable}agent-device is off`);
    expect(allocatesReceived(off)).toHaveLength(0);
  });
});
