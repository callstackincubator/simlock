import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  adminSession,
  commandsReceived,
  Member,
  Rig,
  setUp,
  envelopeOf,
  hex,
  grantedOnGateway,
  heartbeat,
  command,
  fleetLeases,
  workerLeaseFor,
  grantedDevice,
  wipes,
  first,
  leaveOutOfNextListing,
  advance,
  restarted,
  restartedWorker,
  sleep,
} from "./test-gateway.js";

async function devicesOf(
  member: Member,
): Promise<readonly { readonly id: string; readonly address?: string; readonly state: string }[]> {
  return (await (
    await member.daemon
  ).dispatch("list.get", { kind: "devices" }, adminSession)) as never;
}

describe("the agent-device front, through a gateway: after a restart", { timeout: 90_000 }, () => {
  it.each([
    ["a worker restart", async (rig: Rig, member: Member) => restartedWorker(rig, member)],
    [
      "a gateway restart, then a worker restart",
      async (rig: Rig, member: Member) => {
        await restarted(rig, member, 1);
        return restartedWorker(rig, member);
      },
    ],
    [
      "a worker restart, then a gateway restart",
      async (rig: Rig, member: Member) => {
        const next = await restartedWorker(rig, member);
        await restarted(rig, next, 1);
        return next;
      },
    ],
  ])(
    "through a gateway, %s leaves the lease working and the device unwiped, and an `open` relayed through the gateway reaches the worker's same fake daemon and answers ok",
    async (_case, restart) => {
      const rig = await setUp();
      const original = first(rig);
      await grantedOnGateway(rig, 1);
      const leased = await grantedDevice(original);
      const member = await restart(rig, original);
      expect(member.fake.leases.has(hex(1))).toBe(false);
      const wiped = wipes(member);

      const answer = await envelopeOf(await heartbeat(rig, 1));

      expect(answer.error).toBeUndefined();
      expect(answer.result).toMatchObject({ ok: true });
      expect(member.fake.leases.get(hex(1))?.address).toBe(leased.address);
      expect(await workerLeaseFor(member, 1)).toBeDefined();
      expect(wipes(member)).toBe(wiped);
      const commands = commandsReceived(member);
      const opened = await envelopeOf(await command(rig, "open", 1));
      expect(opened.error).toBeUndefined();
      expect(opened.result).toMatchObject({ ok: true });
      expect(commandsReceived(member)).toBe(commands + 1);
    },
  );
});

describe(
  "the agent-device front, through a gateway: a close after a restart",
  { timeout: 90_000 },
  () => {
    it.each([
      [
        "a gateway restart keeps a lease allocated with retainOnClose",
        "gateway",
        { retainOnClose: true },
        false,
      ],
      ["a worker restart ends a lease allocated without it", "worker", {}, true],
    ] as const)(
      "through a gateway, after %s, a close that names no ended lease: the fleet lease list",
      async (_case, restart, extra, ends) => {
        const rig = await setUp();
        await grantedOnGateway(rig, 1, extra);
        const original = first(rig);
        const member =
          restart === "gateway"
            ? (await restarted(rig, original, 1), original)
            : await restartedWorker(rig, original);
        expect((await envelopeOf(await heartbeat(rig, 1))).error).toBeUndefined();
        expect((await envelopeOf(await command(rig, "snapshot", 1))).error).toBeUndefined();

        const closed = await envelopeOf(await command(rig, "close", 1));

        expect(closed.result).toMatchObject({ ok: true });
        expect(JSON.stringify(closed)).not.toContain("endedLeases");
        if (ends) {
          await expect.poll(async () => (await fleetLeases(rig)).length).toBe(0);
        } else {
          await sleep(50);
          expect((await fleetLeases(rig)).map((lease) => lease.id)).toEqual([hex(1)]);
          expect(member.fake.leases.get(hex(1))?.retainOnClose).toBe(true);
        }
      },
    );

    // why: the CLI without `--json` asks agent-device to stream (`meta.requestProgress`), which answers HTTP 200 with a frame per line; this is the refusal agent-device 0.22.4 itself sent for a command naming a lease it does not hold, the daemon's own paths and ids replaced.
    const recordedRefusal = readFileSync(
      new URL("./fixtures/agent-device-0.22.4-lease-not-active.ndjson", import.meta.url),
      "utf8",
    );

    it.each(
      (["a worker restart", "agent-device restarting alone"] as const).flatMap((restart) =>
        (["close", "session"] as const).flatMap((name) =>
          ([false, true] as const).map((retain) => [restart, name, retain] as const),
        ),
      ),
    )(
      "through a gateway, after %s, a `%s` sent first with progress asked for, which agent-device refuses as recorded, is answered as a lost lease (retainOnClose %s)",
      async (restart, name, retain) => {
        const rig = await setUp();
        await grantedOnGateway(rig, 1, retain ? { retainOnClose: true } : {});
        const original = first(rig);
        const member =
          restart === "a worker restart"
            ? await restartedWorker(rig, original)
            : (original.fake.restart(), original);
        expect(member.fake.leases.has(hex(1))).toBe(false);
        member.fake.streamNextCommand([recordedRefusal]);

        const answer = await envelopeOf(
          await command(
            rig,
            name,
            1,
            {},
            {
              meta: { requestProgress: "command" },
              ...(name === "session" ? { positionals: ["save-script"], session: "gw-s1" } : {}),
            },
          ),
        );

        expect(JSON.stringify(answer)).not.toMatch(/Lease is not active|Refresh daemon metadata/);
        if (name === "session") {
          expect(answer.error?.message).toContain("run `open`");
          expect((await fleetLeases(rig)).map((lease) => lease.id)).toEqual([hex(1)]);
        } else if (retain) {
          expect(answer.error).toBeUndefined();
          expect(answer.result).toMatchObject({ ok: true });
          expect(member.fake.leases.get(hex(1))?.retainOnClose).toBe(true);
          // why: the front ends a lease from a close's reply in the background, with no event to wait for, so proving it sends no release lets that work run first.
          await sleep(50);
          expect((await fleetLeases(rig)).map((lease) => lease.id)).toEqual([hex(1)]);
        } else {
          expect(answer.error).toBeUndefined();
          expect(answer.result).toMatchObject({ ok: true });
          await expect.poll(async () => (await fleetLeases(rig)).length).toBe(0);
        }
      },
    );

    it("through a gateway, after a worker restart, a close sent as the session's first call, which agent-device answers `Lease is not active`, answers ok and ends the fleet lease and its device", async () => {
      const rig = await setUp({ workers: [{ label: "w1", platform: "android" }] });
      await grantedOnGateway(rig, 1, { platform: "android" });
      const original = first(rig);
      const leased = (await devicesOf(original)).find((device) => device.address !== undefined);
      expect(leased?.state).toBe("leased");
      const member = await restartedWorker(rig, original);
      // why: agent-device 0.22.4 refuses a command naming a lease it does not hold before it runs it (`assertLeaseAdmission`, `Kl()` in dist/src/internal/daemon.js); the fake runs it, so the refusal is scripted.
      member.fake.failNextCommand({
        code: "UNAUTHORIZED",
        details: { dispatched: "no", reason: "LEASE_NOT_FOUND" },
        message: "Lease is not active",
      });

      const closed = await envelopeOf(await command(rig, "close", 1));

      expect(member.fake.rpcRequests("agent_device.lease.heartbeat")).toEqual([]);
      expect(closed.error).toBeUndefined();
      expect(closed.result).toMatchObject({ ok: true });
      await expect.poll(async () => (await fleetLeases(rig)).length).toBe(0);
      await expect
        .poll(
          async () => (await devicesOf(member)).find((device) => device.id === leased?.id)?.state,
        )
        .toBe("deleted");
    });
  },
);

describe(
  "the agent-device front, through a gateway: a worker still starting",
  { timeout: 90_000 },
  () => {
    it.each([
      ["inside the first grant's TTL", 0],
      ["past the first grant's TTL, after two renewing heartbeats", 2],
    ])(
      "through a gateway, a worker still starting, whose list leaves the lease out while the index holds it, gets the retryable reply and keeps the lease, %s",
      async (_case, renewals) => {
        const rig = await setUp();
        await grantedOnGateway(rig, 1);
        for (let renewed = 0; renewed < renewals; renewed += 1) {
          await advance(rig, 100_000);
          expect((await envelopeOf(await heartbeat(rig, 1))).error).toBeUndefined();
        }
        const member = await restartedWorker(rig, first(rig));
        const listing = leaveOutOfNextListing(rig.gateway, hex(1));

        const answer = await envelopeOf(await heartbeat(rig, 1));

        expect(listing.cut()).toBe(1);
        expect(answer.error).toMatchObject({
          data: { retriable: true },
          message:
            "agent-device is not available on this simlock: the lease is being restored after an agent-device restart; try again",
        });
        expect((await fleetLeases(rig)).map((lease) => lease.id)).toEqual([hex(1)]);
        expect(member.fake.leases.has(hex(1))).toBe(false);
        expect((await envelopeOf(await heartbeat(rig, 1))).error).toBeUndefined();
      },
    );
  },
);
