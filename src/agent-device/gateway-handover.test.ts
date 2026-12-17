import { describe, expect, it, vi } from "vitest";

import { leased } from "./test-gateway-front.js";
import {
  allocate,
  allocatesReceived,
  command,
  advance,
  dropUplink,
  slowCatalogMs,
  viewOf,
  envelopeOf,
  first,
  fleetLeases,
  grantedDevice,
  heartbeat,
  hex,
  principals,
  secrets,
  restarted,
  restartedWorker,
  notAvailable,
  send,
  sessionFor,
  setUp,
  track,
  untilConnected,
  untilRead,
  untilRedialed,
  type Member,
  type Rig,
} from "./test-gateway.js";

// why: the host names agent-device's lease of each open itself (X37), so a test finds the n-th open's id from what a worker's agent-device got; the owner's ids are `hex(n)`.
type Worker = Pick<Member, "fake" | "phone">;
const openIds = (daemon: Member["fake"]): string[] => [
  ...new Set(
    daemon
      .rpcRequests("agent_device.lease.allocate")
      .map((request) => String(request.params?.["leaseId"]))
      .filter((id) => !/^0{31}/u.test(id)),
  ),
];
const openId = (member: Worker, n: number, phone = false): string =>
  openIds(phone ? member.phone : member.fake)[n - 1] ?? "no-open";
const opensOf = (member: Worker, n: number) =>
  member.fake
    .rpcRequests("agent_device.lease.allocate")
    .filter((request) => request.params?.["leaseId"] === openId(member, n));
const releasedOf = (member: Worker, n: number) =>
  member.fake
    .rpcRequests("agent_device.lease.release")
    .filter((request) => request.params?.["leaseId"] === openId(member, n));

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
      expect(opensOf(member, 1)).toHaveLength(1);
      expect((await grantedDevice(member)).address).toBe(
        member.fake.leases.get(openId(member, 1))?.address,
      );

      // why: a flag naming another device is refused at the gateway's front as I8 says, before anything reaches the worker, and the next open works.
      const flagged = await setUp();
      const flaggedWorker = first(flagged);
      const chosen = await handedOver(flagged);
      for (const [flag, extra] of [
        ["--device", { device: "iPhone 15" }],
        ["--physical", { physical: true }],
        ["--platform", { platform: "android" }],
        ["--udid", { udid: "not-the-address" }],
      ] as const) {
        const refusedOpen = await envelopeOf(
          await allocate(flagged, 1, extra, { token: chosen.secret }),
        );
        expect(refusedOpen.error?.message).toBe(
          `refused: the handed-over lease's device is already chosen; drop ${flag}`,
        );
        expect(allocatesReceived(flaggedWorker)).toHaveLength(0);
      }
      const afterFlags = await envelopeOf(await allocate(flagged, 1, {}, { token: chosen.secret }));
      expect(afterFlags.result).toMatchObject({ ok: true });
      expect(opensOf(flaggedWorker, 1)).toHaveLength(1);

      const away = await setUp();
      const gone = first(away);
      const unread = await handedOver(away);
      await dropUplink(away, gone);
      const unreachable = await envelopeOf(await allocate(away, 1, {}, { token: unread.secret }));
      expect(unreachable.error?.data?.details).toMatchObject({ reason: "WORKER_UNREACHABLE" });
      expect(allocatesReceived(gone)).toHaveLength(0);
      // why: a probe is answered 200 with the reason in its body, as the owner's is when no worker serves.
      const probe = await send(away, "/health", { token: unread.secret });
      expect(probe.status).toBe(200);
      expect(await probe.json()).toMatchObject({ ok: false, reason: "WORKER_UNREACHABLE" });

      // why: the uplink drops while an open waits, whether agent-device then makes a lease for it or refuses it.
      for (const refusing of [false, true]) {
        const cut = await setUp();
        const worker = first(cut);
        const dropped = await handedOver(cut);
        worker.fake.holdAllocate();
        if (refusing)
          worker.fake.failNextAllocate({
            code: "DEVICE_IN_USE",
            details: { reason: "DEVICE_LEASE_BUSY" },
            message: "device is in use by another session",
          });
        const opening = track(allocate(cut, 1, {}, { token: dropped.secret }));
        await expect.poll(() => opensOf(worker, 1).length).toBe(1);
        await dropUplink(cut, worker);
        worker.fake.letAllocateGo();
        const cutOff = await opening.promise.then(envelopeOf, () => undefined);
        // why: the agent is told to try again and gets no lease from an open the uplink cut.
        expect(cutOff?.result).toBeUndefined();
        expect(cutOff?.error?.data).toMatchObject({ retriable: true });
        await untilConnected(cut, worker);
        const again = await envelopeOf(await allocate(cut, 2, {}, { token: dropped.secret }));
        expect(again.result).toMatchObject({ ok: true });
        expect(releasedOf(worker, 1)).toHaveLength(1);
        expect(worker.fake.leases.has(openId(worker, 1))).toBe(false);
      }
    });

    it("B10: through a gateway, an open on a lease whose worker is connected but not yet read answers try again, and a second open while the first waits is refused", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { secret } = await handedOver(rig);
      await dropUplink(rig, member);
      member.latency["listCatalog"] = slowCatalogMs;
      await advance(rig, 2_000, 500);
      await vi.waitFor(
        async () => {
          const view = await viewOf(rig, member.label);
          expect(view?.connection).toBe("connected");
          expect(view?.catalogReadAt).toBeUndefined();
        },
        { timeout: 10_000 },
      );

      const unread = await envelopeOf(await allocate(rig, 1, {}, { token: secret }));

      expect(unread.error?.data?.details).toMatchObject({ reason: "WORKER_UNREACHABLE" });
      expect(unread.error?.data).toMatchObject({ retriable: true });
      expect(allocatesReceived(member)).toHaveLength(0);
      await advance(rig, 9_000, 1_000);
      await untilRead(rig, member);
      const retried = await envelopeOf(await allocate(rig, 2, {}, { token: secret }));
      expect(retried.result).toMatchObject({ ok: true });
      expect(opensOf(member, 1)).toHaveLength(1);

      const waiting = await setUp();
      const worker = first(waiting);
      const held = await handedOver(waiting);
      worker.fake.holdAllocate();
      const opening = track(allocate(waiting, 1, {}, { token: held.secret }));
      await expect.poll(() => opensOf(worker, 1).length).toBe(1);

      const second = await envelopeOf(await allocate(waiting, 2, {}, { token: held.secret }));

      expect(second.error?.message).toBe(
        `refused: lease ${held.l1} is already open in agent-device; close it first`,
      );
      expect(openId(worker, 2)).toBe("no-open");
      worker.fake.letAllocateGo();
      expect((await envelopeOf(await opening.promise)).result).toMatchObject({ ok: true });
      expect(allocatesReceived(worker)).toHaveLength(1);
    });

    it("B11: through a gateway, every call on a handed-over phone lease, naming it or none, goes to the worker's phone daemon", async () => {
      const rig = await setUp({ workers: [{ label: "w1", phone: true, platform: "android" }] });
      const member = first(rig);
      const { secret } = await handedOver(rig, { physical: true, platform: "android" });
      const token = { token: secret };

      const opened = await envelopeOf(await allocate(rig, 1, { platform: undefined }, token));
      expect(opened.result).toMatchObject({ ok: true });
      await command(rig, "snapshot", openId(member, 1, true), token);
      await command(rig, "snapshot", undefined, token);

      // why: the simulator daemon being down must not refuse a call on a phone lease; the worker reads the phone daemon's status.
      member.fake.setUnavailable("down");
      const unnamed = await command(rig, "snapshot", undefined, token);
      expect(unnamed.status).toBe(200);

      expect(member.phone.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
      expect(member.phone.rpcRequests("agent_device.command")).toHaveLength(3);
      expect(member.fake.requests.filter((request) => request.path.endsWith("/rpc"))).toEqual([]);
    });

    it("B11: through a gateway, a call naming none is sent with the handed-over lease's tenant, as one naming it is", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { secret } = await handedOver(rig);
      const token = { token: secret };
      await allocate(rig, 1, {}, token);
      const tenant = (): string | undefined => member.fake.requests.at(-1)?.tenant;
      await command(rig, "snapshot", openId(member, 1), token);
      const named = tenant();
      await command(rig, "session_list", undefined, token);
      const unnamed = tenant();
      await command(rig, "close", undefined, token, { flags: { shutdown: true } });

      // why: the worker's attach makes the tenant, and the gateway's own tenant for the call is replaced by it.
      expect(named).toBe(opensOf(member, 1)[0]?.tenant);
      expect(named).toMatch(/^[0-9a-f]{32}$/);
      expect(unnamed).toBe(named);
      expect(tenant()).toBe(named);

      // why: a header naming a lease the handover credential does not hold is refused at the gateway, before it is relayed under L1's tenant.
      await allocate(rig, 2, {}, { token: secrets.one });
      const upload = (named: string) =>
        send(rig, "/upload/preflight", {
          body: "{}",
          headers: { "x-agent-device-lease-id": named },
          token: secret,
        });
      const ticketHeaders = async (response: Response): Promise<unknown> =>
        ((await response.json()) as { upload: { headers: unknown } }).upload.headers;
      const byHeader = await upload(openId(member, 1));
      expect(byHeader.status).toBe(200);
      expect(await ticketHeaders(byHeader)).toMatchObject({ authorization: `Bearer ${secret}` });
      // why: a call naming no lease is the attached lease's, so its ticket carries the bearer for the PUT.
      const unnamedUpload = await send(rig, "/upload/preflight", { body: "{}", token: secret });
      expect(unnamedUpload.status).toBe(200);
      expect(await ticketHeaders(unnamedUpload)).toMatchObject({
        authorization: `Bearer ${secret}`,
      });
      const relayed = member.fake.requests.length;
      const foreign = await upload(hex(2));
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toMatchObject({
        error: `refused: lease ${hex(2)} is not one of yours`,
      });
      expect(member.fake.requests).toHaveLength(relayed);
    });

    it("B13: after a gateway restart nothing is adopted, a heartbeat of the old id answers LEASE_NOT_FOUND, and an open releases the worker's earlier agent-device lease first or answers try again", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { secret } = await handedOver(rig);
      const token = { token: secret };
      await allocate(rig, 1, {}, token);
      const oldId = openId(member, 1);
      await allocate(rig, 3, {}, { token: secrets.one });
      await restarted(rig, member, 2);

      const beat = await envelopeOf(await heartbeat(rig, oldId, {}, token));
      expect(beat.error?.data).toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "LEASE_NOT_FOUND" },
      });
      member.fake.answerNextReleaseWith("<html>bad gateway</html>");
      const refused = await envelopeOf(await allocate(rig, 2, {}, token));
      expect(refused.error?.message).toBe(
        `${notAvailable}could not end an earlier open on this lease; try again`,
      );
      expect(openId(member, 2)).toBe("no-open");
      const reopened = await envelopeOf(await allocate(rig, 2, {}, token));

      expect(reopened.result).toMatchObject({ ok: true });
      expect(
        member.fake
          .rpcRequests("agent_device.lease.release")
          .map((request) => request.params?.["leaseId"]),
      ).toEqual([oldId, oldId]);
      expect(opensOf(member, 2)).toHaveLength(1);
      // why: a restart rebuilds the owner's own lease for the owner's calls, and the handover credential is never offered it.
      const ownerLease = await send(rig, "/upload/preflight", {
        body: "{}",
        headers: leased(3),
        token: secret,
      });
      expect(ownerLease.status).toBe(403);
    });

    it("B13: through a gateway, a worker that restarted behind a gateway that did not answers the heartbeat of the open LEASE_NOT_FOUND, sends no allocate for it, and the next open works", async () => {
      const rig = await setUp();
      const { l1, secret } = await handedOver(rig);
      const token = { token: secret };
      await allocate(rig, 1, {}, token);
      const stale = openId(first(rig), 1);
      const member = await restartedWorker(rig, first(rig), [l1]);
      const opens = () => member.fake.rpcRequests("agent_device.lease.allocate").length;
      const before = opens();

      const beat = await envelopeOf(await heartbeat(rig, stale, {}, token));

      expect(beat.error?.data).toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "LEASE_NOT_FOUND" },
      });
      expect(opens()).toBe(before);
      const reopened = await envelopeOf(await allocate(rig, 2, {}, token));
      expect(reopened.result).toMatchObject({ ok: true });
      expect(opens()).toBe(before + 1);
    });

    it("B12: through a gateway, the owner's release ends agent-device's lease on the worker and the secret is refused after", async () => {
      const rig = await setUp();
      const member = first(rig);
      const { l1, owner, secret } = await handedOver(rig);
      const token = { token: secret };
      const released = () =>
        member.fake
          .rpcRequests("agent_device.lease.release")
          .map((request) => request.params?.["leaseId"]);
      await allocate(rig, 1, {}, token);
      const attachedId = openId(member, 1);
      await command(rig, "snapshot", attachedId, token);

      await rig.gateway.dispatch("lease.release", { leaseId: l1 }, owner);

      await expect.poll(released).toEqual([attachedId]);
      expect((await heartbeat(rig, attachedId, {}, token)).status).toBe(401);
    });

    it("B12: through a gateway, the agent's close ends the lease and the secret is refused after", async () => {
      const closing = await setUp();
      const joined = first(closing);
      const agent = await handedOver(closing);
      await allocate(closing, 1, {}, { token: agent.secret });
      const id = openId(joined, 1);
      await command(closing, "open", id, { token: agent.secret });

      await command(closing, "close", id, { token: agent.secret });

      await expect.poll(async () => (await fleetLeases(closing)).length).toBe(0);
      expect((await heartbeat(closing, id, {}, { token: agent.secret })).status).toBe(401);
      expect(joined.fake.leases.has(id)).toBe(false);
    });

    it("B12: through a gateway, after the worker restarts, a close sent first, which agent-device answers `Lease is not active`, answers ok and ends the lease and the secret", async () => {
      const rig = await setUp();
      const { l1, secret } = await handedOver(rig);
      const token = { token: secret };
      await allocate(rig, 1, {}, token);
      const id = openId(first(rig), 1);
      await command(rig, "open", id, token);
      const member = await restartedWorker(rig, first(rig), [l1]);
      // why: agent-device 0.22.4 refuses a command naming a lease it does not hold before it runs it (`Kl()` in dist/src/internal/daemon.js); the fake runs it, so the refusal is scripted.
      member.fake.failNextCommand({
        code: "UNAUTHORIZED",
        details: { dispatched: "no", reason: "LEASE_NOT_FOUND" },
        message: "Lease is not active",
      });

      const closed = await envelopeOf(await command(rig, "close", id, token));

      expect(closed.error).toBeUndefined();
      expect(closed.result).toMatchObject({ ok: true });
      await expect.poll(async () => (await fleetLeases(rig)).length).toBe(0);
      expect((await heartbeat(rig, id, {}, token)).status).toBe(401);
    });

    it("B12: through a gateway, the owner's release while an open waits ends the lease and leaves no agent-device lease", async () => {
      const waiting = await setUp();
      const worker = first(waiting);
      const pending = await handedOver(waiting);
      worker.fake.holdAllocate();
      const opening = track(allocate(waiting, 1, {}, { token: pending.secret }));
      await expect.poll(() => opensOf(worker, 1).length).toBe(1);
      const ending = track(
        waiting.gateway.dispatch("lease.release", { leaseId: pending.l1 }, pending.owner),
      );
      await expect.poll(() => opensOf(worker, 1).length).toBe(2);
      worker.fake.letAllocateGo();
      await expect.poll(() => ending.done(), { timeout: 5_000 }).toBe(true);

      expect((await envelopeOf(await opening.promise)).result).toBeUndefined();
      expect(worker.fake.leases.has(openId(worker, 1))).toBe(false);
      expect(releasedOf(worker, 1)).toHaveLength(1);
      expect((await allocate(waiting, 2, {}, { token: pending.secret })).status).toBe(401);
    });

    it("B12: through a gateway, the owner's release ends the lease though the worker's release hangs", async () => {
      const hanging = await setUp();
      const hung = first(hanging);
      const stuck = await handedOver(hanging);
      await allocate(hanging, 1, {}, { token: stuck.secret });
      const hungId = openId(hung, 1);
      hung.fake.hangNextRelease();
      const stuckEnd = track(
        hanging.gateway.dispatch("lease.release", { leaseId: stuck.l1 }, stuck.owner),
      );
      await expect.poll(() => hung.fake.rpcRequests("agent_device.lease.release").length).toBe(1);
      await advance(hanging, 60_000);

      await expect.poll(() => stuckEnd.done(), { timeout: 5_000 }).toBe(true);
      expect(await fleetLeases(hanging)).toEqual([]);
      expect((await heartbeat(hanging, hungId, {}, { token: stuck.secret })).status).toBe(401);
    });

    it("B12: through a gateway, a lease id the owner asks for again after a day opens, and the first secret stays refused", async () => {
      const regranted = await setUp();
      const again = first(regranted);
      const request = { leaseId: "lse_again", platform: "ios" };
      const firstGrant = await handedOver(regranted, request);
      await allocate(regranted, 1, {}, { token: firstGrant.secret });
      again.fake.hangNextRelease();
      const firstEnd = track(
        regranted.gateway.dispatch("lease.release", { leaseId: "lse_again" }, firstGrant.owner),
      );
      await advance(regranted, 60_000);
      await expect.poll(() => firstEnd.done(), { timeout: 5_000 }).toBe(true);
      // why: a lease id is held for a day after its end, so the owner can ask for it again only after that.
      await advance(regranted, 25 * 60 * 60_000, 60 * 60_000);
      await untilRedialed(regranted, again);

      const secondGrant = await handedOver(regranted, request);
      const reopened = await envelopeOf(
        await allocate(regranted, 2, {}, { token: secondGrant.secret }),
      );

      expect(reopened.result).toMatchObject({ ok: true });
      expect(opensOf(again, 2)).toHaveLength(1);
      expect((await allocate(regranted, 3, {}, { token: firstGrant.secret })).status).toBe(401);
    });

    it("B12: through a gateway, the owner's release of a phone lease frees the phone and sends no agent-device release", async () => {
      const phones = await setUp({ workers: [{ label: "w1", phone: true, platform: "android" }] });
      const handset = first(phones);
      const held = await handedOver(phones, { physical: true, platform: "android" });
      await allocate(phones, 1, { platform: undefined }, { token: held.secret });
      const [phoneId] = [...handset.phone.leases.keys()];
      expect(phoneId).toMatch(/^[0-9a-f]{32}$/);

      await phones.gateway.dispatch("lease.release", { leaseId: held.l1 }, held.owner);

      await expect.poll(() => handset.phone.leases.has(phoneId as string)).toBe(false);
      expect(handset.fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);
    });
  },
);
