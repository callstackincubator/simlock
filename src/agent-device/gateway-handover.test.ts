import { describe, expect, it } from "vitest";

import {
  allocate,
  allocatesReceived,
  command,
  dropUplink,
  envelopeOf,
  first,
  fleetLeases,
  grantedDevice,
  hex,
  principals,
  sessionFor,
  setUp,
  track,
  untilConnected,
  type Rig,
} from "./test-gateway.js";

async function handedOver(rig: Rig, request: Record<string, unknown> = { platform: "ios" }) {
  const owner = sessionFor(principals.one);
  const grant = await rig.gateway.dispatch(
    "lease.request",
    { ...request, requesterId: "coordinator", requires: ["agent-device"] },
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

      const away = await setUp();
      const gone = first(away);
      const unread = await handedOver(away);
      await dropUplink(away, gone);
      const unreachable = await envelopeOf(await allocate(away, 1, {}, { token: unread.secret }));
      expect(unreachable.error?.data?.details).toMatchObject({ reason: "WORKER_UNREACHABLE" });
      expect(allocatesReceived(gone)).toHaveLength(0);

      const cut = await setUp();
      const worker = first(cut);
      worker.fake.enforceIssuedIds();
      const dropped = await handedOver(cut);
      worker.fake.holdAllocate();
      const opening = track(allocate(cut, 1, {}, { token: dropped.secret }));
      await expect.poll(() => allocatesReceived(worker, 1).length).toBe(1);
      await dropUplink(cut, worker);
      worker.fake.letAllocateGo();
      await opening.promise.catch(() => undefined);
      await untilConnected(cut, worker);
      const again = await envelopeOf(await allocate(cut, 2, {}, { token: dropped.secret }));
      expect(again.result).toMatchObject({ ok: true });
      expect(
        worker.fake
          .rpcRequests("agent_device.lease.release")
          .filter((request) => request.params?.["leaseId"] === hex(1)),
      ).toHaveLength(1);
      expect(worker.fake.leases.has(hex(1))).toBe(false);
    });

    it("B11: through a gateway, every call on a handed-over phone lease, naming it or none, goes to the worker's phone daemon", async () => {
      const rig = await setUp({ workers: [{ label: "w1", phone: true, platform: "android" }] });
      const member = first(rig);
      const { secret } = await handedOver(rig, { physical: true, platform: "android" });
      const token = { token: secret };

      const opened = await envelopeOf(await allocate(rig, 1, { platform: undefined }, token));
      expect(opened.result).toMatchObject({ ok: true });
      await command(rig, "snapshot", 1, token);
      await command(rig, "snapshot", undefined, token);

      expect(member.phone.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
      expect(member.phone.rpcRequests("agent_device.command")).toHaveLength(2);
      expect(member.fake.requests.filter((request) => request.path.endsWith("/rpc"))).toEqual([]);
    });
  },
);
