import { describe, expect, it } from "vitest";

import { addressField } from "./shared/selectors.js";
import { advance, track } from "./test-edge.js";
import {
  allocateParams,
  allocatesReceived,
  granted,
  envelopeOf,
  hex,
  leases,
  notAvailable,
  principals,
  receivedAllocate,
  refusal,
  rpc,
  scope,
  secrets,
  sessionFor,
  setUp,
  sleep,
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

    const released = (rig: Rig, n: number) =>
      rig.fake
        .rpcRequests("agent_device.lease.release")
        .filter((r) => r.params?.["leaseId"] === hex(n));
    const opens = (rig: Rig, secret: string, n: number) =>
      rpc(rig, "agent_device.lease.allocate", allocateParams(n), { token: secret });
    const nextOpenWorks = async (rig: Rig, secret: string) => {
      expect((await envelopeOf(await opens(rig, secret, 9))).result).toMatchObject({ ok: true });
    };

    const hungUp = await setUp();
    hungUp.fake.enforceIssuedIds();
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
    await expect.poll(() => released(hungUp, 1).length).toBe(1);
    expect(released(hungUp, 1)[0]?.params).toMatchObject({ runId: scope.runId });
    expect(hungUp.fake.leases.has(hex(1))).toBe(false);
    await nextOpenWorks(hungUp, dropped.secret);

    for (const holding of [true, false]) {
      const lost = await setUp();
      lost.fake.enforceIssuedIds();
      const mute = await handedOver(lost);
      if (holding) lost.fake.scriptAllocates({ lostReply: "<html>bad gateway</html>" });
      else lost.fake.answerNextAllocateWith("<html>bad gateway</html>");
      const noReply = await envelopeOf(await opens(lost, mute.secret, 1));
      expect(noReply.error?.data?.code).toBe("COMMAND_FAILED");
      expect(lost.fake.leases.has(hex(1))).toBe(false);
      expect(allocatesReceived(lost, 1)).toHaveLength(2);
      expect(released(lost, 1)).toHaveLength(1);
      await nextOpenWorks(lost, mute.secret);
    }

    const issued = await setUp();
    issued.fake.enforceIssuedIds();
    const taken = await handedOver(issued);
    await granted(issued, 1);
    const clash = await envelopeOf(await opens(issued, taken.secret, 1));
    expect(clash.error?.data).toMatchObject({
      code: "INVALID_ARGS",
      details: { reason: "LEASE_ID_IN_USE" },
    });
    expect(issued.fake.leases.has(hex(1))).toBe(true);
    expect(released(issued, 1)).toHaveLength(0);
    await nextOpenWorks(issued, taken.secret);

    const silent = await setUp();
    silent.fake.enforceIssuedIds();
    const quiet = await handedOver(silent);
    silent.fake.scriptAllocates({ lostReply: "<html>bad gateway</html>" }, "hang", "hang");
    const first = track(opens(silent, quiet.secret, 1));
    await expect.poll(() => allocatesReceived(silent, 1).length).toBe(2);
    await advance(silent, 10_000);
    expect((await envelopeOf(await first.promise)).error?.data?.code).toBe("COMMAND_FAILED");
    const retry = track(opens(silent, quiet.secret, 2));
    await expect.poll(() => allocatesReceived(silent, 1).length).toBe(3);
    await advance(silent, 10_000);
    const tryAgain = await envelopeOf(await retry.promise);
    expect(tryAgain.error?.message).toBe(
      `${notAvailable}could not end an earlier open on this lease; try again`,
    );
    expect(allocatesReceived(silent, 2)).toHaveLength(0);
    await nextOpenWorks(silent, quiet.secret);
    expect(released(silent, 1)).toHaveLength(1);
  });
});
