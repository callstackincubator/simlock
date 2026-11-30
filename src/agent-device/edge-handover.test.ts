import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import { heartbeat, setUpWithPhone, track } from "./test-edge.js";
import {
  allocateParams,
  allocatesReceived,
  command,
  forwarded,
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
  runCommand,
  sessionFor,
  sleep,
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
    const { platform: _named, ...unnamed } = allocateParams(1);
    const deviceKey = "ios:mobile:00008110-001A2B3C4D5E";
    rig.fake.nameDeviceKeyInNextReply(deviceKey);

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
    });
    await forwarded(rig, () =>
      runCommand(rig, "snapshot", 1, { meta: { deviceKey } }, { token: secret }),
    );

    const second = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(2), { token: secret }),
    );
    expect(second.error).toMatchObject(
      refusal(`refused: lease ${grant.lease.id} is already open in agent-device; close it first`),
    );
    expect(allocatesReceived(rig)).toHaveLength(1);

    const racing = await setUp();
    const raced = await handedOver(racing);
    racing.fake.holdAllocate();
    const opening = track(
      rpc(racing, "agent_device.lease.allocate", allocateParams(1), { token: raced.secret }),
    );
    await expect.poll(() => allocatesReceived(racing, 1).length).toBe(1);
    const other = track(
      rpc(racing, "agent_device.lease.allocate", allocateParams(2), { token: raced.secret }),
    );
    await expect.poll(() => other.done()).toBe(true);
    const meanwhile = await envelopeOf(await other.promise);
    expect(meanwhile.error).toMatchObject(
      refusal(
        `refused: lease ${raced.grant.lease.id} is already open in agent-device; close it first`,
      ),
    );
    racing.fake.letAllocateGo();
    expect((await envelopeOf(await opening.promise)).result).toMatchObject({ ok: true });
    expect(allocatesReceived(racing)).toHaveLength(1);

    const hungUp = await setUp();
    const dropped = await handedOver(hungUp);
    hungUp.fake.holdAllocate();
    const hangUp = new AbortController();
    const waiting = track(
      rpc(hungUp, "agent_device.lease.allocate", allocateParams(1), {
        signal: hangUp.signal,
        token: dropped.secret,
      }),
    );
    await expect.poll(() => allocatesReceived(hungUp, 1).length).toBe(1);
    hangUp.abort();
    await waiting.promise.catch(() => undefined);
    await sleep(50);
    hungUp.fake.letAllocateGo();
    await expect.poll(() => hungUp.fake.leases.has(hex(1))).toBe(false);
    const retried = await envelopeOf(
      await rpc(hungUp, "agent_device.lease.allocate", allocateParams(2), {
        token: dropped.secret,
      }),
    );
    expect(retried.result).toMatchObject({ ok: true });

    const lost = await setUp();
    const mute = await handedOver(lost);
    lost.fake.answerNextAllocateWith("<html>bad gateway</html>");
    const noReply = await envelopeOf(
      await rpc(lost, "agent_device.lease.allocate", allocateParams(1), { token: mute.secret }),
    );
    expect(noReply.error?.data?.code).toBe("COMMAND_FAILED");
    expect(lost.fake.rpcRequests("agent_device.lease.release")).toMatchObject([
      { params: { leaseId: hex(1) } },
    ]);
    expect(await leases(lost)).toHaveLength(1);
    const again = await envelopeOf(
      await rpc(lost, "agent_device.lease.allocate", allocateParams(2), { token: mute.secret }),
    );
    expect(again.result).toMatchObject({ ok: true });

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
      403,
    );
    await refused(
      rig,
      () => rpc(rig, "agent_device.lease.allocate", allocateParams(2), agent),
      `refused: lease ${hex(2)} is not one of yours`,
      403,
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

    const phones = await setUpWithPhone();
    const phone = await phones.daemon.dispatch(
      "lease.request",
      { model: "Pixel 8", physical: true, platform: "android", requesterId: "coordinator" },
      sessionFor(principals.one),
    );
    const { secret: phoneSecret } = await phones.daemon.dispatch(
      "lease.handover",
      { leaseId: phone.lease.id },
      sessionFor(principals.one),
    );
    await rpc(phones, "agent_device.lease.allocate", allocateParams(1, { platform: "android" }), {
      token: phoneSecret,
    });
    await command(phones, "snapshot", undefined, { token: phoneSecret });
    expect(phones.phone.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
    expect(
      phones.phone
        .rpcRequests("agent_device.command")
        .filter((request) => request.params?.["command"] === "snapshot"),
    ).toHaveLength(1);
    expect(phones.fake.rpcRequests("agent_device.command")).toEqual([]);
  });

  it("B12: the agent's close ends the handed-over lease and the secret with it, a close after retainOnClose keeps both leases and the secret, and the owner's release ends agent-device's lease by its own id, removes its session folders and refuses the secret", async () => {
    const attached = async (extra: Record<string, unknown> = {}) => {
      const rig = await setUp();
      const { grant, secret } = await handedOver(rig);
      await rpc(rig, "agent_device.lease.allocate", allocateParams(1, extra), { token: secret });
      await command(rig, "snapshot", 1, { token: secret });
      return { l1: grant.lease.id as string, rig, secret };
    };
    const refusedStatus = (rig: Rig, secret: string) =>
      heartbeat(rig, 1, {}, { token: secret }).then((answer) => answer.status);

    const closing = await attached();
    await command(closing.rig, "close", 1, { token: closing.secret });
    await expect.poll(async () => (await leases(closing.rig)).length).toBe(0);
    expect(closing.rig.fake.leases.has(hex(1))).toBe(false);
    expect(await refusedStatus(closing.rig, closing.secret)).toBe(401);

    const retained = await attached({ retainOnClose: true });
    await command(retained.rig, "close", 1, { token: retained.secret });
    await sleep(20);
    expect((await leases(retained.rig)).map((lease) => lease.id)).toEqual([retained.l1]);
    expect(retained.rig.fake.leases.has(hex(1))).toBe(true);
    expect(await refusedStatus(retained.rig, retained.secret)).toBe(200);

    const restored = await attached({ retainOnClose: true });
    restored.rig.fake.restart();
    expect((await heartbeat(restored.rig, 1, {}, { token: restored.secret })).status).toBe(200);
    await command(restored.rig, "snapshot", 1, { token: restored.secret });
    await command(restored.rig, "close", 1, { token: restored.secret });
    await sleep(20);
    expect((await leases(restored.rig)).map((lease) => lease.id)).toEqual([restored.l1]);

    const unnamed = await attached();
    unnamed.rig.fake.streamNextCommand([
      `${JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        result: { command: "close", data: { endedLeases: [{ leaseId: hex(1) }] }, ok: true },
      })}\n`,
    ]);
    await command(unnamed.rig, "close", undefined, { token: unnamed.secret });
    await expect.poll(async () => (await leases(unnamed.rig)).length).toBe(0);

    const owned = await attached();
    const tenant = `${principals.one.replace(/_/gu, "_5f_")}.${owned.l1.replace(/_/gu, "_5f_")}`;
    const folder = join(
      dirname(owned.rig.stateDbPath),
      "agent-device",
      "sessions",
      `${tenant}_${hex(1)}`,
    );
    await owned.rig.filesystem.mkdirp(folder);
    await owned.rig.daemon.dispatch(
      "lease.release",
      { leaseId: owned.l1 },
      sessionFor(principals.one),
    );
    await expect
      .poll(() => owned.rig.fake.rpcRequests("agent_device.lease.release").length)
      .toBe(1);
    expect(owned.rig.fake.rpcRequests("agent_device.lease.release")[0]).toMatchObject({
      params: { leaseId: hex(1) },
      tenant,
    });
    await expect.poll(() => owned.rig.filesystem.exists(folder)).toBe(false);
    expect(await refusedStatus(owned.rig, owned.secret)).toBe(401);

    // why: the owner chose the lease id, so it can be granted again, and the new grant's open is its own.
    owned.rig.clock.advance(1_000);
    const owner = sessionFor(principals.one);
    const again = await owned.rig.daemon.dispatch(
      "lease.request",
      { leaseId: owned.l1, model: "iPhone 16", platform: "ios", requesterId: "coordinator" },
      owner,
    );
    const { secret } = await owned.rig.daemon.dispatch(
      "lease.handover",
      { leaseId: again.lease.id },
      owner,
    );
    const reopened = await envelopeOf(
      await rpc(owned.rig, "agent_device.lease.allocate", allocateParams(1), { token: secret }),
    );
    expect(reopened).toMatchObject({ result: { ok: true } });
  });

  it("B13: after a worker restart nothing of the owner's is adopted under the handover credential, its calls naming the old open are refused, open attaches again, and the owner's own lease still renews", async () => {
    const first = await setUp();
    const { grant, secret } = await handedOver(first);
    await granted(first, 2);
    await rpc(first, "agent_device.lease.allocate", allocateParams(1), { token: secret });
    // why: a worker restart restarts agent-device with it, and its leases are in memory.
    const rig = await first.restart(() => first.fake.restart());

    await refused(
      rig,
      () => command(rig, "snapshot", 1, { token: secret }),
      `refused: lease ${hex(1)} is not one of yours`,
      403,
    );
    await refused(
      rig,
      () => command(rig, "snapshot", 2, { token: secret }),
      `refused: lease ${hex(2)} is not one of yours`,
      403,
    );
    const again = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(3), { token: secret }),
    );

    expect(again.error).toBeUndefined();
    expect(again.result).toMatchObject({ ok: true });
    expect(receivedAllocate(rig, 3)).toMatchObject({ leaseId: hex(3) });
    expect((await leases(rig)).map((lease) => lease.id)).toContain(grant.lease.id);
    const owner = await envelopeOf(await heartbeat(rig, 2));
    expect(owner.result).toMatchObject({ ok: true });
  });
});
