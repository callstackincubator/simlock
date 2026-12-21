import { describe, expect, it } from "vitest";
import {
  commandsReceived,
  secrets,
  principals,
  notAvailable,
  Envelope,
  Member,
  Rig,
  sleep,
  setUp,
  send,
  envelopeOf,
  hex,
  grantedOnGateway,
  release,
  heartbeat,
  command,
  fleetLeases,
  deadlineOf,
  expectEndedBySimlock,
  tapDispatch,
  heartbeatsReceived,
  first,
  restarted,
  dropUplink,
  untilConnected,
} from "./test-gateway.js";
import {
  notYoursOnGateway,
  leased,
  listedByGateway,
  addressOfLease,
  pathsReceived,
  listedNames,
} from "./test-gateway-front.js";

const unreachableReason =
  "the worker holding this device is not connected to the gateway; try again";

const unreachableMessage = `${notAvailable}${unreachableReason}`;

function expectUnreachable(answer: Envelope): void {
  expect(answer.result).toBeUndefined();
  expect(answer.error).toMatchObject({
    data: {
      details: { reason: "WORKER_UNREACHABLE" },
      message: unreachableMessage,
      retriable: true,
    },
    message: unreachableMessage,
  });
}

async function commandWorks(rig: Rig, member: Member, n: number): Promise<void> {
  const before = commandsReceived(member);
  const answer = await envelopeOf(await command(rig, "snapshot", n));
  expect(answer.error).toBeUndefined();
  expect(answer.result).toBeDefined();
  expect(commandsReceived(member)).toBe(before + 1);
}

describe(
  "the agent-device front, through a gateway: an unreachable worker",
  {
    timeout: 90_000,
  },
  () => {
    it("while the worker is disconnected, the simlock lease is not released, and the front's entry is not marked ended", async () => {
      const rig = await setUp();
      const member = first(rig);
      await grantedOnGateway(rig, 1);
      await listedByGateway(rig, 1);
      const tap = tapDispatch(rig.gateway);
      await dropUplink(rig, member);

      expectUnreachable(await envelopeOf(await heartbeat(rig, 1)));
      expectUnreachable(await envelopeOf(await release(rig, 1)));

      expect(tap.operations).not.toContain("lease.release");
      expect((await fleetLeases(rig)).map((lease) => lease.id)).toEqual([hex(1)]);
      await untilConnected(rig, member);
      const beat = await envelopeOf(await heartbeat(rig, 1));
      expect(beat.error).toBeUndefined();
      expect(beat.result).toMatchObject({ ok: true });
    });

    it("a worker that stays disconnected past the TTL: once it reconnects, the next heartbeat answers `LEASE_ENDED_BY_HOST`", async () => {
      const rig = await setUp();
      const member = first(rig);
      await grantedOnGateway(rig, 1);
      await listedByGateway(rig, 1);
      await dropUplink(rig, member);

      // why: one jump fires the worker's redial and the lease's expiry together, before the new socket is up.
      await sleep(50);
      rig.clock.advance(130_000);
      await untilConnected(rig, member);

      expectEndedBySimlock(await envelopeOf(await heartbeat(rig, 1)));
    });
  },
);

describe(
  "the agent-device front, through a gateway: after a gateway restart",
  {
    timeout: 90_000,
  },
  () => {
    it("after a gateway restart and the worker's reconnect, the next heartbeat for the lease reaches the worker's agent-device daemon and renews the simlock lease, and a following command works", async () => {
      const rig = await setUp();
      const member = first(rig);
      await grantedOnGateway(rig, 1, { ttlMs: 60_000 });
      await listedByGateway(rig, 1);
      await restarted(rig, member, 1);
      const received = heartbeatsReceived(member);

      const beat = await envelopeOf(await heartbeat(rig, 1, { ttlMs: 120_000 }));

      expect(beat.result).toMatchObject({ ok: true });
      expect(heartbeatsReceived(member)).toBe(received + 1);
      expect(await deadlineOf(member, 1)).toBe(rig.clock.now() + 120_000);
      await commandWorks(rig, member, 1);
    });

    it("after a gateway restart, a command, a release, `devices` and an upload with the lease header, each as the token's first request, work on the adopted lease", async () => {
      const rig = await setUp();
      const member = first(rig);
      await grantedOnGateway(rig, 1);
      await listedByGateway(rig, 1);

      await restarted(rig, member, 1);
      await commandWorks(rig, member, 1);

      await restarted(rig, member, 1);
      member.fake.listDevices([{ id: addressOfLease(rig, 1), name: "adopted" }]);
      expect(await listedNames(await command(rig, "devices", undefined))).toEqual(["adopted"]);

      await restarted(rig, member, 1);
      const preflight = await send(rig, "/upload/preflight", { body: "{}", headers: leased(1) });
      expect(preflight.status).toBe(200);
      expect(pathsReceived(member)).toContain("/upload/preflight");

      await restarted(rig, member, 1);
      const released = await envelopeOf(await release(rig, 1));
      expect(released.result).toMatchObject({ data: { released: true }, ok: true });
      expect(await fleetLeases(rig)).toEqual([]);
    });

    it("after a gateway restart, a lease of another token is not adopted, and a heartbeat naming it is refused", async () => {
      const rig = await setUp();
      const member = first(rig);
      await grantedOnGateway(rig, 1, {}, { token: secrets.two });
      await expect.poll(async () => (await fleetLeases(rig, principals.two)).length).toBe(1);
      await rig.restart();
      await untilConnected(rig, member);
      await expect.poll(async () => (await fleetLeases(rig, principals.two)).length).toBe(1);
      const received = commandsReceived(member);

      const beat = await envelopeOf(await heartbeat(rig, 1));
      const devices = await envelopeOf(await command(rig, "devices", undefined));

      expect(beat.error?.message).toBe(notYoursOnGateway(1));
      expect(devices.result).toMatchObject({ data: { devices: [] }, ok: true });
      expect(commandsReceived(member)).toBe(received);
    });
  },
);
