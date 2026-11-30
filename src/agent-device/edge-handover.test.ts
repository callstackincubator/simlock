import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import { heartbeat } from "./test-edge.js";
import {
  allocateParams,
  allocatesReceived,
  command,
  granted,
  refused,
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

  it("B11: every call is held to the handed-over lease: the attached lease's is forwarded with its tenant, another lease's, the owner's included, is refused 403, one naming none is sent with the lease's tenant, a heartbeat renews it and the owner's other entries stay untouched", async () => {
    const rig = await setUp({ maxRunning: 4 });
    await granted(rig, 2);
    const { grant, secret } = await handedOver(rig);
    const agent = { token: secret };
    const l1 = grant.lease.id as string;
    const tenantOfL1 = `${principals.one.replace(/_/gu, "_5f_")}.${l1.replace(/_/gu, "_5f_")}`;
    const snapshotTenants = () =>
      rig.fake
        .rpcRequests("agent_device.command")
        .filter((request) => request.params?.["command"] === "snapshot")
        .map((request) => request.tenant);
    await rpc(rig, "agent_device.lease.allocate", allocateParams(1), agent);

    await command(rig, "snapshot", 1, agent);
    await command(rig, "snapshot", undefined, agent);
    await refused(
      rig,
      () => command(rig, "snapshot", 2, agent),
      `refused: lease ${hex(2)} is not one of yours`,
    );
    await command(rig, "devices", undefined, agent);
    rig.clock.advance(100_000);
    const before = (await leases(rig)).find((lease) => lease.id === l1)?.ttlDeadline ?? 0;
    const beat = await envelopeOf(await heartbeat(rig, 1, {}, agent));
    await command(rig, "snapshot", 1, agent);
    const owner = await envelopeOf(await heartbeat(rig, 2));

    expect(snapshotTenants()).toEqual([tenantOfL1, tenantOfL1, tenantOfL1]);
    expect(beat.result).toMatchObject({ ok: true });
    expect((await leases(rig)).find((lease) => lease.id === l1)?.ttlDeadline).toBeGreaterThan(
      before,
    );
    expect(owner.result).toMatchObject({ ok: true });
  });
});
