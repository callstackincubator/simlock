import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AttachedMap } from "./front/attached-map.js";

import { RESTORE_HEADER } from "./shared/paths.js";
import { addressField } from "./shared/selectors.js";
import {
  advance,
  heartbeat,
  setUpWithPhone,
  simlockPicks,
  tapDispatch,
  track,
} from "./test-edge.js";
import {
  allocateParams,
  allocatesReceived,
  forwarded,
  granted,
  envelopeOf,
  hex,
  leases,
  notAvailable,
  principals,
  refusal,
  refused,
  runCommand,
  rpc,
  scope,
  secrets,
  send,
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

// why: the host names agent-device's lease of each open itself (X37), so a test finds the n-th open's id from what agent-device got; the owner's ids are `hex(n)`.
const openId = (rig: Rig, n: number): string =>
  [
    ...new Set(
      allocatesReceived(rig)
        .map((request) => String(request.params?.["leaseId"]))
        .filter((id) => !/^0{31}/u.test(id)),
    ),
  ][n - 1] ?? "no-open";
const opensOf = (rig: Rig, n: number) =>
  allocatesReceived(rig).filter((request) => request.params?.["leaseId"] === openId(rig, n));
const released = (rig: Rig, n: number) =>
  rig.fake
    .rpcRequests("agent_device.lease.release")
    .filter((r) => r.params?.["leaseId"] === openId(rig, n));
const beat = (rig: Rig, extra: Record<string, unknown>, token: { token: string }, n = 1) =>
  heartbeat(rig, openId(rig, n), extra, token);
const opens = (rig: Rig, secret: string, n: number) =>
  rpc(rig, "agent_device.lease.allocate", allocateParams(n), { token: secret });
const nextOpenWorks = async (rig: Rig, secret: string) => {
  expect((await envelopeOf(await opens(rig, secret, 9))).result).toMatchObject({ ok: true });
};

const wipeOperations = new Set(["reclaim", "shutdown", "destroy"]);
const wipes = (rig: Rig): number =>
  rig.driver.calls.filter((call) => wipeOperations.has(call.operation)).length;

const alreadyOpen = (id: string) =>
  refusal(`refused: lease ${id} is already open in agent-device; close it first`);

// why: the agent hangs up on an open that agent-device then makes a lease for, and on one it then refuses.
async function hangUpOnOpen(refusing: boolean): Promise<void> {
  const hungUp = await setUp();
  const dropped = await handedOver(hungUp);
  hungUp.fake.holdAllocate();
  if (refusing) {
    hungUp.fake.failNextAllocate({
      code: "DEVICE_IN_USE",
      details: { reason: "DEVICE_LEASE_BUSY" },
      message: "device is in use by another session",
    });
  }
  const hangUp = new AbortController();
  const waiting = track(
    rpc(hungUp, "agent_device.lease.allocate", allocateParams(1), {
      signal: hangUp.signal,
      token: dropped.secret,
    }),
  );
  await expect.poll(() => opensOf(hungUp, 1).length).toBe(1);
  hangUp.abort();
  await waiting.promise.catch(() => undefined);
  await sleep(50);
  hungUp.fake.letAllocateGo();
  await expect.poll(() => released(hungUp, 1).length).toBe(1);
  expect(released(hungUp, 1)[0]?.params).toMatchObject({ runId: scope.runId });
  expect(hungUp.fake.leases.has(openId(hungUp, 1))).toBe(false);
  await nextOpenWorks(hungUp, dropped.secret);
}

// why: an open whose reply is lost, with the lease made and with the allocate answered by something that is not a reply.
const badGateway = "<html>bad gateway</html>";
// why: the proxy cuts an allocate it waited on too long and answers an RPC error while agent-device goes on to make the lease.
const timedOut = JSON.stringify({
  error: {
    code: -32_000,
    data: { code: "COMMAND_FAILED", message: "upstream timed out" },
    message: "upstream timed out",
  },
  id: 1,
  jsonrpc: "2.0",
});
const lostReplies = [
  {
    name: "lost reply, bad gateway",
    lose: (fake: Rig["fake"]) => fake.scriptAllocates({ lostReply: badGateway }),
  },
  {
    name: "bad gateway answer",
    lose: (fake: Rig["fake"]) => fake.answerNextAllocateWith(badGateway),
  },
  {
    name: "proxy timeout",
    lose: (fake: Rig["fake"]) => fake.scriptAllocates({ lostReply: timedOut }),
  },
];

async function lostReplyOpen(
  lose: (fake: Rig["fake"]) => void,
  next: Record<string, unknown> = {},
): Promise<void> {
  const lost = await setUp();
  const mute = await handedOver(lost);
  lose(lost.fake);
  const noReply = await envelopeOf(await opens(lost, mute.secret, 1));
  expect(noReply.error?.data?.code).toBe("COMMAND_FAILED");
  expect(lost.fake.leases.has(openId(lost, 1))).toBe(false);
  expect(opensOf(lost, 1)).toHaveLength(2);
  expect(released(lost, 1)).toHaveLength(1);
  const retried = await rpc(lost, "agent_device.lease.allocate", allocateParams(9, next), {
    token: mute.secret,
  });
  expect((await envelopeOf(retried)).result).toMatchObject({ ok: true });
}

const restoring = `${notAvailable}the lease is being restored after an agent-device restart; try again`;
const reallocates = [
  {
    name: "refused",
    failing: async (rig: Rig, secret: string) => {
      rig.fake.failNextAllocate({
        code: "INVALID_ARGS",
        details: { reason: "LEASE_ID_IN_USE" },
        message: "lease id in use",
      });
      return beat(rig, {}, { token: secret });
    },
  },
  {
    name: "silent for 10 s",
    failing: async (rig: Rig, secret: string) => {
      rig.fake.holdAllocate();
      const pending = track(beat(rig, {}, { token: secret }));
      await expect.poll(() => opensOf(rig, 1)).toHaveLength(2);
      await advance(rig, 10_000);
      await expect.poll(() => pending.done(), { timeout: 2_000 }).toBe(true);
      // why: the next heartbeat's re-allocate must reach agent-device while the silent one still waits.
      const next = track(beat(rig, {}, { token: secret }));
      await expect.poll(() => opensOf(rig, 1)).toHaveLength(3);
      rig.fake.letAllocateGo();
      await next.promise;
      return pending.promise;
    },
  },
] as const;

describe("the agent-device front under a handover credential", () => {
  it("B10: open attaches agent-device on the handed-over lease's device, leases nothing and keeps the platform, backend and retainOnClose, and a second open is refused", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    const { platform: _named, ...unnamed } = allocateParams(1, { retainOnClose: true });

    const answer = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", unnamed, { token: secret }),
    );

    expect(answer.result).toMatchObject({ ok: true });
    expect(await leases(rig)).toHaveLength(1);
    const [opened] = allocatesReceived(rig);
    expect(opened?.params).toMatchObject({
      [addressField("ios")]: grant.device.address,
      backend: "ios-instance",
      platform: "ios",
      retainOnClose: true,
    });
    // why: the CLI uses the id the reply names from then on (X37), so the host may choose one of its own; the tenant is the host's, never the principal's or the lease's.
    const hostId = opened?.params?.["leaseId"];
    expect(hostId).toMatch(/^[0-9a-f]{32}$/);
    expect(hostId).not.toBe(hex(1));
    expect(opened?.tenant).toMatch(/^[0-9a-f]{32}$/);
    const { lease } = (answer.result ?? {})["data"] as { lease: { leaseId: string } };
    expect(lease.leaseId).toBe(hostId);
    const renewed = await envelopeOf(
      await rpc(
        rig,
        "agent_device.lease.heartbeat",
        { ...scope, leaseId: lease.leaseId },
        { token: secret },
      ),
    );
    expect(renewed.result).toMatchObject({ ok: true });
    expect(rig.fake.rpcRequests("agent_device.lease.heartbeat")[0]?.tenant).toBe(opened?.tenant);
    expect(allocatesReceived(rig)).toHaveLength(1);

    const second = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(2), { token: secret }),
    );
    expect(second.error).toMatchObject(alreadyOpen(grant.lease.id));
    expect(allocatesReceived(rig)).toHaveLength(1);
  });

  it.each([
    ["--device", { device: "iPhone 15" }],
    ["--os", { osVersion: "18.0" }],
    ["--image-tag", { imageTag: "tag" }],
    ["--device-mode", { deviceMode: "slim" }],
    ["--device-baseline", { deviceBaseline: "base" }],
    ["--physical", { physical: true }],
    ["--platform", { platform: "android" }],
    ["--platform", { backend: "android-instance" }],
    ["--udid", { udid: "not-the-address" }],
    ["--serial", { serial: "not-the-address" }],
  ])(
    "B10: an open that names %s other than the handed-over lease's device is refused before anything is sent, and the next open works",
    async (flag, extra) => {
      const rig = await setUp();
      const { secret } = await handedOver(rig);
      await refused(
        rig,
        () => rpc(rig, "agent_device.lease.allocate", allocateParams(1, extra), { token: secret }),
        `refused: the handed-over lease's device is already chosen; drop ${flag}`,
      );
      expect(allocatesReceived(rig)).toHaveLength(0);
      await nextOpenWorks(rig, secret);
    },
  );

  it.each([
    ["its own platform", { platform: "ios" }],
    ["its own backend and no platform", { backend: "ios-instance", platform: undefined }],
    ["no platform", { platform: undefined }],
    ["an unknown --target, which is not read", { target: "no-such-target" }],
    ["its own address as udid", { udid: "ADDRESS" }],
  ])(
    "B10: an open that names %s attaches agent-device on the lease's device",
    async (_name, extra) => {
      const rig = await setUp();
      const { grant, secret } = await handedOver(rig);
      const params = { ...extra } as Record<string, unknown>;
      if (params["udid"] === "ADDRESS") params["udid"] = grant.device.address;
      const answer = await envelopeOf(
        await rpc(rig, "agent_device.lease.allocate", allocateParams(1, params), { token: secret }),
      );
      expect(answer.result).toMatchObject({ ok: true });
      const [opened] = allocatesReceived(rig);
      expect(opened?.params).toMatchObject({
        [addressField("ios")]: grant.device.address,
        backend: "ios-instance",
        platform: "ios",
      });
      expect(opened?.params).not.toHaveProperty("target");
    },
  );

  it("B10: while the first open waits, a second open is refused and a devices call shows only the handed-over lease's device", async () => {
    const racing = await setUp();
    const raced = await handedOver(racing);
    racing.fake.holdAllocate();
    const opening = track(
      rpc(racing, "agent_device.lease.allocate", allocateParams(1), { token: raced.secret }),
    );
    await expect.poll(() => opensOf(racing, 1).length).toBe(1);
    const meanwhile = await envelopeOf(
      await rpc(racing, "agent_device.lease.allocate", allocateParams(2), { token: raced.secret }),
    );
    expect(meanwhile.error).toMatchObject(alreadyOpen(raced.grant.lease.id));
    const racedAddress = raced.grant.device.address as string;
    racing.fake.listDevices([{ id: racedAddress }, { id: "d-other" }]);
    const listed = await envelopeOf(
      await runCommand(racing, "devices", undefined, {}, { token: raced.secret }),
    );
    const waitingData = listed.result?.["data"] as { devices: { id: string }[] };
    expect(waitingData.devices.map(({ id }) => id)).toEqual([racedAddress]);
    racing.fake.letAllocateGo();
    expect((await envelopeOf(await opening.promise)).result).toMatchObject({ ok: true });
    expect(allocatesReceived(racing)).toHaveLength(1);
  });

  it("B10: an open on a handed-over lease the owner already opened is refused while it is still open, and works after a worker restart that ended agent-device's lease", async () => {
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
    // why: a worker restart restarts its agent-device, which then holds no lease of the owner's, so nothing is left to refuse.
    const afterRestart = await owned.restart(() => owned.fake.restart());
    const opened = await envelopeOf(
      await rpc(afterRestart, "agent_device.lease.allocate", allocateParams(2), {
        token: ownSecret,
      }),
    );
    expect(opened.result).toMatchObject({ ok: true });
    expect(allocatesReceived(afterRestart)).toHaveLength(2);
  });

  it("B10: an open while agent-device is off answers not available and sends no allocate", async () => {
    const off = await setUp();
    const away = await handedOver(off);
    off.fake.setUnavailable("agent-device is off");
    const unavailable = await envelopeOf(
      await rpc(off, "agent_device.lease.allocate", allocateParams(1), { token: away.secret }),
    );
    expect(unavailable.error?.message).toBe(`${notAvailable}agent-device is off`);
    expect(unavailable.error?.data?.code).toBe("COMMAND_FAILED");
    expect(allocatesReceived(off)).toHaveLength(0);
    expect(await leases(off)).toHaveLength(1);
  });

  it("B10: an open that carries the front's own re-allocate mark is still an open, the mark being the front's alone", async () => {
    const marked = await setUp();
    const agent = await handedOver(marked);

    const opened = await envelopeOf(
      await rpc(marked, "agent_device.lease.allocate", allocateParams(1), {
        headers: { [RESTORE_HEADER]: "1" },
        token: agent.secret,
      }),
    );

    expect(opened.result).toMatchObject({ ok: true });
    expect(opensOf(marked, 1)).toHaveLength(1);
  });

  it.each([
    ["makes a lease", false],
    ["refuses", true],
  ])(
    "B10: when the agent hangs up on an open agent-device %s, the lease it made is released and the next open works",
    async (_case, refusing) => {
      await hangUpOnOpen(refusing);
    },
  );

  it.each(lostReplies)(
    "B10: an open whose reply is lost ($name) is released once and the next open works, from the same client id or another",
    async ({ lose }) => {
      await lostReplyOpen(lose);
      await lostReplyOpen(lose, { clientId: "client-2" });
    },
  );

  it("B10: while the owner's own open waits for agent-device, an open on its handed-over lease is refused at once", async () => {
    // why: the owner's allocate under L1's id has been forwarded and agent-device has not answered, so neither the owner's map nor the record holds it yet.
    const waitingOwner = await setUp();
    const ownerOpening = track(
      (async () => {
        waitingOwner.fake.holdAllocate();
        return rpc(waitingOwner, "agent_device.lease.allocate", allocateParams(1), {
          token: secrets.one,
        });
      })(),
    );
    await expect.poll(() => allocatesReceived(waitingOwner, 1).length).toBe(1);
    const waitingSecret = await handedOverLease(waitingOwner, hex(1));
    for (const id of [2, 1]) {
      const attempt = track(opens(waitingOwner, waitingSecret, id));
      // why: a refusal answers at once; an open sent on would wait for the held allocate.
      await expect.poll(() => attempt.done(), { timeout: 2_000 }).toBe(true);
      expect((await envelopeOf(await attempt.promise)).error).toMatchObject(alreadyOpen(hex(1)));
    }
    expect(allocatesReceived(waitingOwner)).toHaveLength(1);
    waitingOwner.fake.letAllocateGo();
    expect((await envelopeOf(await ownerOpening.promise)).result).toMatchObject({ ok: true });
    expect(waitingOwner.fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);
    expect(waitingOwner.fake.leases.has(hex(1))).toBe(true);
  });

  it("B10: an open naming the id of another lease works as any other, agent-device never sees that id from it, and the owner's end leaves the owner's folder", async () => {
    const issued = await setUp();
    const taken = await handedOver(issued);
    await granted(issued, 1);
    const clash = await envelopeOf(await opens(issued, taken.secret, 1));
    expect(clash.result).toMatchObject({ ok: true });
    expect(allocatesReceived(issued, 1)).toHaveLength(1);
    expect(issued.fake.leases.has(hex(1))).toBe(true);
    expect(released(issued, 1)).toHaveLength(0);
    const sessionsOf = join(dirname(issued.stateDbPath), "agent-device", "sessions");
    const ownerFolder = join(sessionsOf, hex(1));
    const attachFolder = join(sessionsOf, `${opensOf(issued, 1)[0]?.tenant}_lease`);
    await issued.filesystem.mkdirp(ownerFolder);
    await issued.filesystem.mkdirp(attachFolder);

    await issued.daemon.dispatch(
      "lease.release",
      { leaseId: taken.grant.lease.id },
      sessionFor(principals.one),
    );

    await expect.poll(() => issued.filesystem.exists(attachFolder), { timeout: 5_000 }).toBe(false);
    expect(await issued.filesystem.exists(ownerFolder)).toBe(true);
    expect(issued.fake.leases.has(hex(1))).toBe(true);
  });

  it("B10: an open whose earlier open cannot be ended answers try again, and the next open works", async () => {
    const silent = await setUp();
    const quiet = await handedOver(silent);
    silent.fake.scriptAllocates({ lostReply: "<html>bad gateway</html>" }, "hang", "hang");
    const first = track(opens(silent, quiet.secret, 1));
    await expect.poll(() => opensOf(silent, 1).length).toBe(2);
    await advance(silent, 9_999);
    expect(await first.done()).toBe(false);
    await advance(silent, 1);
    expect((await envelopeOf(await first.promise)).error?.data?.code).toBe("COMMAND_FAILED");
    const retry = track(opens(silent, quiet.secret, 2));
    await expect.poll(() => opensOf(silent, 1).length).toBe(3);
    await advance(silent, 10_000);
    const tryAgain = await envelopeOf(await retry.promise);
    expect(tryAgain.error?.message).toBe(
      `${notAvailable}could not end an earlier open on this lease; try again`,
    );
    expect(opensOf(silent, 2)).toHaveLength(0);
    await nextOpenWorks(silent, quiet.secret);
    expect(released(silent, 1)).toHaveLength(1);
  });

  it.each(reallocates)(
    "B13: a heartbeat whose re-allocate is $name is a retryable reply that keeps the simlock lease, and the next heartbeat recovers",
    async ({ failing }) => {
      const forgot = await setUp();
      const held = await handedOver(forgot);
      expect((await envelopeOf(await opens(forgot, held.secret, 1))).result).toMatchObject({
        ok: true,
      });
      forgot.fake.restart();

      const answer = await envelopeOf(await failing(forgot, held.secret));

      expect(answer.error).toMatchObject({ data: { retriable: true }, message: restoring });
      expect(released(forgot, 1)).toHaveLength(0);
      expect(await leases(forgot)).toHaveLength(1);
      const recovered = await envelopeOf(await beat(forgot, {}, { token: held.secret }));
      expect(recovered.result).toMatchObject({ ok: true });
      await forgot.daemon.dispatch(
        "lease.release",
        { leaseId: held.grant.lease.id },
        sessionFor(principals.one),
      );
      await expect.poll(() => released(forgot, 1).length).toBe(1);
    },
  );

  it("B11: every call is held to the handed-over lease: sent with its tenant, named or not, and any other lease, the owner's included, refused", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    const address = grant.device.address as string;
    const token = { token: secret };
    const lastTenant = () => rig.fake.requests.at(-1)?.tenant;
    const listedIds = async (response: Response): Promise<unknown> => {
      const data = (await envelopeOf(response)).result?.["data"] as { devices: { id: string }[] };
      return data.devices.map((device) => device.id);
    };
    rig.fake.listDevices([{ id: address }, { id: "d-other" }]);

    expect(await listedIds(await runCommand(rig, "devices", undefined, {}, token))).toEqual([
      address,
    ]);
    // why: the attach's tenant is made with it, so the call that comes before the open already carries the tenant the open and every later call carry.
    const tenant = lastTenant();
    expect(tenant).toMatch(/^[0-9a-f]{32}$/);
    const before = rig.fake.requests.length;
    const notOpen = await envelopeOf(await runCommand(rig, "snapshot", undefined, {}, token));
    expect(notOpen.error?.data).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "LEASE_NOT_FOUND" },
    });
    expect(rig.fake.requests).toHaveLength(before);
    expect((await send(rig, "/health", token)).status).toBe(200);
    const plainBefore = rig.fake.requests.length;
    for (const [path, options] of [
      ["/upload/preflight", { body: "{}" }],
      ["/upload/direct/ticket-1", { body: "x", method: "PUT" }],
      ["/artifacts/a1", {}],
    ] as const) {
      const plain = await send(rig, path, { ...options, ...token });
      expect(await plain.json()).toMatchObject({ ok: false, reason: "LEASE_NOT_FOUND" });
    }
    expect(rig.fake.requests).toHaveLength(plainBefore);

    const deviceKey = "ios:mobile:00008110-001A2B3C4D5E";
    rig.fake.nameDeviceKeyInNextReply(deviceKey);
    const opened = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(1), { token: secret }),
    );
    expect(opened.result).toMatchObject({ ok: true });
    expect(opensOf(rig, 1)[0]?.tenant).toBe(tenant);
    const attachedId = openId(rig, 1);
    await granted(rig, 2);

    await forwarded(rig, () => runCommand(rig, "snapshot", attachedId, {}, token));
    expect(lastTenant()).toBe(tenant);
    // why: a body past 1 MiB is not an RPC call, and passes through unread.
    const upload = track(
      send(rig, "/upload/direct/ticket-1", {
        body: "x".repeat(2 * 1024 * 1024),
        method: "PUT",
        ...token,
      }),
    );
    await expect.poll(() => upload.done(), { timeout: 5_000 }).toBe(true);
    expect((await upload.promise).status).toBe(200);
    expect(lastTenant()).toBe(tenant);
    // why: the proxy confines diagnostics to sessions under the caller's tenant, which is the attach's.
    const diagnostics = `/sessions/${String(tenant)}%3As1/requests/r1/diagnostics`;
    await send(rig, diagnostics, token);
    expect(rig.fake.requests.at(-1)).toMatchObject({ path: diagnostics, tenant });
    // why: agent-device 0.22 serves an artifact only to the tenant and lease id that made it: the open's tenant, and the id its reply named.
    await send(rig, "/artifacts/a1", {
      headers: { "x-agent-device-lease-id": attachedId },
      ...token,
    });
    expect(rig.fake.requests.at(-1)).toMatchObject({
      leaseHeader: attachedId,
      path: "/artifacts/a1",
      tenant,
    });
    await forwarded(rig, () => runCommand(rig, "session_list", undefined, {}, token));
    expect(lastTenant()).toBe(tenant);
    await forwarded(rig, () =>
      runCommand(rig, "close", undefined, { flags: { shutdown: true } }, token),
    );
    expect(lastTenant()).toBe(tenant);
    expect(await listedIds(await runCommand(rig, "devices", undefined, {}, token))).toEqual([
      address,
    ]);
    await refused(
      rig,
      () => runCommand(rig, "snapshot", 2, {}, token),
      `refused: lease ${hex(2)} is not one of yours`,
      403,
    );

    await forwarded(rig, () =>
      runCommand(rig, "snapshot", attachedId, { flags: { udid: address } }, token),
    );
    await forwarded(rig, () =>
      runCommand(rig, "snapshot", undefined, { flags: { udid: address } }, token),
    );
    await forwarded(rig, () =>
      runCommand(rig, "snapshot", attachedId, { meta: { deviceKey } }, token),
    );
    await refused(
      rig,
      () => runCommand(rig, "snapshot", attachedId, { flags: { udid: "another" } }, token),
      simlockPicks,
    );
    await refused(
      rig,
      () =>
        runCommand(rig, "snapshot", attachedId, { meta: { deviceKey: "ios:mobile:other" } }, token),
      simlockPicks,
    );

    await advance(rig, 1_000);
    const tap = tapDispatch(rig);
    const renewed = await envelopeOf(
      await heartbeat(rig, attachedId, { session: "mine", ttlMs: 700_000 }, token),
    );
    expect(renewed.result).toMatchObject({ ok: true });
    // why: a lease call runs in the session the caller named, so the host names it for its tenant, and a command keeps the CLI's (X38).
    const leaseSession = `${tenant}:lease`;
    expect(opensOf(rig, 1)[0]?.params?.["session"]).toBe(leaseSession);
    expect(rig.fake.rpcRequests("agent_device.lease.heartbeat").at(-1)?.params?.["session"]).toBe(
      leaseSession,
    );
    const snapshot = await forwarded(rig, () =>
      runCommand(rig, "snapshot", attachedId, { session: "mine" }, token),
    );
    expect(snapshot["session"]).toBe("mine");
    expect(tap.operations).toContain("lease.renew");
    expect((await leases(rig)).find((lease) => lease.id === grant.lease.id)?.ttlDeadline).toBe(
      rig.clock.now() + 700_000,
    );

    await runCommand(rig, "orientation", attachedId, { positionals: ["landscape-left"] }, token);
    expect(tap.operations).toContain("device.rotate");
    expect(rig.fake.rpcRequests("agent_device.command").at(-1)?.params?.["command"]).not.toBe(
      "orientation",
    );

    const ownerSnapshot = await forwarded(rig, () => runCommand(rig, "snapshot", 2));
    expect(ownerSnapshot["meta"]).toMatchObject({ leaseId: hex(2) });

    const phones = await setUpWithPhone();
    const phoneOwner = sessionFor(principals.one);
    const phoneGrant = await phones.daemon.dispatch(
      "lease.request",
      { physical: true, platform: "android", requesterId: "coordinator" },
      phoneOwner,
    );
    const { secret: phoneSecret } = await phones.daemon.dispatch(
      "lease.handover",
      { leaseId: phoneGrant.lease.id },
      phoneOwner,
    );
    const { platform: _android, ...phoneOpen } = allocateParams(1);
    const phoneOpened = await envelopeOf(
      await rpc(phones, "agent_device.lease.allocate", phoneOpen, { token: phoneSecret }),
    );
    expect(phoneOpened.result).toMatchObject({ ok: true });
    expect(phones.phone.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
    expect(phones.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(0);
    for (const named of [openId(phones, 1), undefined]) {
      const before = phones.phone.rpcRequests("agent_device.command").length;
      await runCommand(phones, "snapshot", named, {}, { token: phoneSecret });
      expect(phones.phone.rpcRequests("agent_device.command")).toHaveLength(before + 1);
    }
    expect(phones.fake.rpcRequests("agent_device.command")).toHaveLength(0);

    // why: an upload on a phone lease goes to the phone daemon, whatever the simulator daemon is doing.
    phones.fake.setUnavailable("agent-device is off");
    const phoneUpload = await send(phones, "/upload/preflight", { body: "{}", token: phoneSecret });
    expect(phoneUpload.status).toBe(200);
    expect(phones.phone.requests.map((request) => request.path)).toContain("/upload/preflight");
  });
  it("B12: the owner's release ends agent-device's lease and its folders, and the credential is refused after, a call and an open alike", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    const token = { token: secret };
    const opened = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(1), token),
    );
    expect(opened.result).toMatchObject({ ok: true });
    await granted(rig, 2);
    const attachedId = openId(rig, 1);
    await forwarded(rig, () =>
      runCommand(rig, "snapshot", attachedId, { session: "my-session" }, token),
    );
    const before = rig.fake.rpcRequests("agent_device.lease.release").length;
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    const tenant = opensOf(rig, 1)[0]?.tenant;
    // why: every folder of the lease starts with its tenant and no other does, whatever name the CLI chose; the lease's own id and another tenant's folder are not its folders.
    const made = [join(sessions, `${tenant}_lease`), join(sessions, `${tenant}_my-session`)];
    const others = [join(sessions, attachedId), join(sessions, `${hex(7)}_my-session`)];
    for (const path of [...made, ...others]) await rig.filesystem.mkdirp(path);

    await rig.daemon.dispatch(
      "lease.release",
      { leaseId: grant.lease.id },
      sessionFor(principals.one),
    );

    await expect
      .poll(() => rig.fake.rpcRequests("agent_device.lease.release").length, { timeout: 5_000 })
      .toBe(before + 1);
    // why: the end's own release names the attach's tenant and its lease session, as the open and the heartbeat do (X38).
    const sent = rig.fake.rpcRequests("agent_device.lease.release").at(-1);
    expect(sent?.tenant).toBe(tenant);
    expect(sent?.params).toMatchObject({ session: `${tenant}:lease`, tenantId: tenant });
    await expect
      .poll(async () => await Promise.all(made.map((path) => rig.filesystem.exists(path))), {
        timeout: 5_000,
      })
      .toEqual([false, false]);
    expect(await Promise.all(others.map((path) => rig.filesystem.exists(path)))).toEqual([
      true,
      true,
    ]);
    const after = await runCommand(rig, "snapshot", attachedId, {}, token);
    expect(after.status).toBe(401);
    const again = await rpc(rig, "agent_device.lease.allocate", allocateParams(1), token);
    expect(again.status).toBe(401);
  });

  it("B12: the agent-device close of an unretained lease ends the simlock lease, with the name or without it, and after a restart of agent-device or not", async () => {
    for (const [restore, naming] of [
      [false, true],
      [true, true],
      [false, false],
      [true, false],
    ] as const) {
      const closing = await setUp();
      closing.fake.findSessionsByTenant();
      const closed = await handedOver(closing);
      const agent = { token: closed.secret };
      await rpc(closing, "agent_device.lease.allocate", allocateParams(1), agent);
      const id = openId(closing, 1);
      await runCommand(closing, "open", id, {}, agent);
      if (restore) {
        closing.fake.restart();
        expect((await envelopeOf(await beat(closing, {}, agent))).result).toMatchObject({
          ok: true,
        });
        await runCommand(closing, "snapshot", id, {}, agent);
      }

      await runCommand(closing, "close", naming ? id : undefined, {}, agent);

      await expect.poll(async () => await leases(closing)).toEqual([]);
      expect((await runCommand(closing, "snapshot", id, {}, agent)).status).toBe(401);
    }
  });

  it.each([
    ["a close", false],
    ["a disconnect, whose close the CLI follows with its own release", true],
  ] as const)(
    "B12: after agent-device restarts alone, a close sent first, which agent-device answers `Lease is not active`, answers ok and ends the simlock lease and the secret: %s",
    async (_case, releasing) => {
      const rig = await setUp();
      const { secret } = await handedOver(rig);
      const agent = { token: secret };
      await rpc(rig, "agent_device.lease.allocate", allocateParams(1), agent);
      const id = openId(rig, 1);
      await runCommand(rig, "open", id, {}, agent);
      rig.fake.restart();
      // why: agent-device 0.22.4 refuses a command naming a lease it does not hold before it runs it (`Kl()` in dist/src/internal/daemon.js); the fake runs it, so the refusal is scripted.
      rig.fake.failNextCommand({
        code: "UNAUTHORIZED",
        details: { dispatched: "no", reason: "LEASE_NOT_FOUND" },
        message: "Lease is not active",
      });

      const closed = await envelopeOf(await runCommand(rig, "close", id, {}, agent));
      if (releasing) await rpc(rig, "agent_device.lease.release", { leaseId: id }, agent);

      expect(closed.error).toBeUndefined();
      expect(closed.result).toMatchObject({ ok: true });
      await expect.poll(async () => await leases(rig)).toEqual([]);
      expect((await runCommand(rig, "snapshot", id, {}, agent)).status).toBe(401);
    },
  );

  it("B12: after agent-device restarts alone, a close of a retainOnClose lease sent first, which agent-device answers `Lease is not active`, is relayed and the lease is not restored", async () => {
    const rig = await setUp();
    const { secret } = await handedOver(rig);
    const agent = { token: secret };
    await rpc(
      rig,
      "agent_device.lease.allocate",
      allocateParams(1, { retainOnClose: true }),
      agent,
    );
    const id = openId(rig, 1);
    await runCommand(rig, "open", id, {}, agent);
    rig.fake.restart();
    const allocates = rig.fake.rpcRequests("agent_device.lease.allocate").length;
    // why: agent-device 0.22.4 refuses a command naming a lease it does not hold before it runs it (`Kl()` in dist/src/internal/daemon.js); the fake runs it, so the refusal is scripted.
    rig.fake.failNextCommand({
      code: "UNAUTHORIZED",
      details: { dispatched: "no", reason: "LEASE_NOT_FOUND" },
      message: "Lease is not active",
    });

    const closed = await envelopeOf(await runCommand(rig, "close", id, {}, agent));

    expect(closed.error).toMatchObject({ message: expect.stringContaining("Lease is not active") });
    expect(rig.fake.leases.has(id)).toBe(false);
    expect(rig.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(allocates);
    expect(await leases(rig)).toHaveLength(1);
  });

  it("B12: a reply naming another lease in endedLeases leaves the handed-over lease, and one naming the attached agent-device lease ends it", async () => {
    const rig = await setUp();
    const { secret } = await handedOver(rig);
    const agent = { token: secret };
    await rpc(rig, "agent_device.lease.allocate", allocateParams(1), agent);
    const id = openId(rig, 1);
    const naming = (leaseId: string) =>
      JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        result: { data: { endedLeases: [{ leaseId, outcome: "released" }] }, ok: true },
      });

    rig.fake.failNextCommandWithStatus(200, naming(hex(7)));
    await runCommand(rig, "snapshot", id, {}, agent);
    await sleep(50);

    expect(await leases(rig)).toHaveLength(1);
    rig.fake.failNextCommandWithStatus(200, naming(id));
    await runCommand(rig, "snapshot", id, {}, agent);
    await expect.poll(async () => await leases(rig)).toEqual([]);
  });

  it("B12: the close of a lease opened with retainOnClose leaves the simlock lease and agent-device's lease, before and after a restart of agent-device", async () => {
    const retained = await setUp();
    retained.fake.findSessionsByTenant();
    const kept = await handedOver(retained);
    const holder = { token: kept.secret };
    await rpc(
      retained,
      "agent_device.lease.allocate",
      allocateParams(1, { retainOnClose: true }),
      holder,
    );
    const kept1 = openId(retained, 1);
    await runCommand(retained, "open", kept1, {}, holder);

    await runCommand(retained, "close", kept1, {}, holder);
    await sleep(50);

    expect(await leases(retained)).toHaveLength(1);
    expect(retained.fake.leases.has(kept1)).toBe(true);
    await forwarded(retained, () => runCommand(retained, "snapshot", kept1, {}, holder));

    retained.fake.restart();
    expect((await envelopeOf(await beat(retained, {}, holder))).result).toMatchObject({
      ok: true,
    });
    expect(retained.fake.leases.get(kept1)?.retainOnClose).toBe(true);
    await runCommand(retained, "open", kept1, {}, holder);
    await runCommand(retained, "close", undefined, {}, holder);
    await sleep(50);

    expect(await leases(retained)).toHaveLength(1);
    expect(retained.fake.leases.has(kept1)).toBe(true);
    await forwarded(retained, () => runCommand(retained, "snapshot", kept1, {}, holder));
  });

  it("B12: the owner's release waits for an open that is in flight, then ends the lease it made", async () => {
    const waiting = await setUp();
    const pendingLease = await handedOver(waiting);
    waiting.fake.holdAllocate();
    const pending = track(
      rpc(waiting, "agent_device.lease.allocate", allocateParams(1), {
        token: pendingLease.secret,
      }),
    );
    await expect.poll(() => opensOf(waiting, 1).length).toBe(1);
    const ending = waiting.daemon.dispatch(
      "lease.release",
      { leaseId: pendingLease.grant.lease.id },
      sessionFor(principals.one),
    );
    await expect.poll(() => opensOf(waiting, 1).length).toBe(2);
    waiting.fake.letAllocateGo();
    await ending;

    expect((await envelopeOf(await pending.promise)).result).toBeUndefined();
    expect(waiting.fake.leases.has(openId(waiting, 1))).toBe(false);
    expect(released(waiting, 1)).toHaveLength(1);
  });

  it("B12: the owner's release while agent-device never answers the settle or the release waits past the 10 s step, cuts that call and starts the reclaim at lease.endWaitMs, and the credential is refused after", async () => {
    for (const stuck of ["settle", "release"] as const) {
      const hanging: Rig = await setUp({ endWaitMs: 30_000 });
      const hung = await handedOver(hanging);
      const token = { token: hung.secret };
      let opening: ReturnType<typeof track<Response>> | undefined;
      if (stuck === "settle") {
        hanging.fake.scriptAllocates({ lostReply: "<html>bad gateway</html>" }, "hang", "hang");
        opening = track(rpc(hanging, "agent_device.lease.allocate", allocateParams(1), token));
        await expect.poll(() => opensOf(hanging, 1).length).toBe(2);
      } else {
        await rpc(hanging, "agent_device.lease.allocate", allocateParams(1), token);
        hanging.fake.hangNextRelease();
      }
      const wipesBefore = wipes(hanging);
      // why: the open's own settle is the attach's to cut when the end starts; only the end's call waits for the ceiling.
      const cutAtStart = stuck === "settle" ? [openId(hanging, 1)] : [];
      const cuts = () => ({
        allocates: [...hanging.fake.abortedAllocates],
        releases: [...hanging.fake.abortedReleases],
      });

      await hanging.daemon.dispatch(
        "lease.release",
        { leaseId: hung.grant.lease.id },
        sessionFor(principals.one),
      );
      await expect
        .poll(() => (stuck === "settle" ? opensOf(hanging, 1) : released(hanging, 1)).length)
        .toBe(stuck === "settle" ? 3 : 1);
      await advance(hanging, 29_000);
      // why: the claim is that nothing is cut, so no event can be awaited; real time lets a wrongly armed cut reach the fake before the assertion.
      await sleep(50);

      expect(cuts()).toEqual({ allocates: cutAtStart, releases: [] });
      expect(wipes(hanging)).toBe(wipesBefore);
      await advance(hanging, 2_000);
      await expect
        .poll(cuts)
        .toEqual(
          stuck === "settle"
            ? { allocates: [openId(hanging, 1), openId(hanging, 1)], releases: [] }
            : { allocates: [], releases: [openId(hanging, 1)] },
        );
      await expect.poll(() => wipes(hanging)).toBeGreaterThan(wipesBefore);
      expect(await leases(hanging)).toEqual([]);
      if (opening !== undefined) {
        expect((await envelopeOf(await opening.promise)).result).toBeUndefined();
      }
      expect(
        (await rpc(hanging, "agent_device.lease.allocate", allocateParams(2), token)).status,
      ).toBe(401);
    }
  });

  it("B12: an open behind a hung-up open is refused as already open, and the owner's release leaves no lease in agent-device", async () => {
    const racedRig = await setUp();
    const raced = await handedOver(racedRig);
    const queued = { token: raced.secret };
    racedRig.fake.holdAllocate();
    const hangUp = new AbortController();
    const firstOpen = track(
      rpc(racedRig, "agent_device.lease.allocate", allocateParams(1), {
        signal: hangUp.signal,
        token: raced.secret,
      }),
    );
    await expect.poll(() => opensOf(racedRig, 1).length).toBe(1);
    hangUp.abort();
    await firstOpen.promise.catch(() => undefined);
    const behind = track(rpc(racedRig, "agent_device.lease.allocate", allocateParams(2), queued));
    await sleep(50);
    expect(openId(racedRig, 2)).toBe("no-open");

    const endingRaced = racedRig.daemon.dispatch(
      "lease.release",
      { leaseId: raced.grant.lease.id },
      sessionFor(principals.one),
    );
    await expect.poll(() => opensOf(racedRig, 1).length).toBe(2);
    racedRig.fake.letAllocateGo();
    await endingRaced;

    const refusedOpen = await envelopeOf(await behind.promise);
    expect(refusedOpen.result).toBeUndefined();
    expect(refusedOpen.error?.data?.message).toContain("is already open in agent-device");
    expect(openId(racedRig, 2)).toBe("no-open");
    expect(racedRig.fake.leases.size).toBe(0);
  });

  it("B12: a lease id granted again a day after an end opens again, and the first grant's secret stays refused", async () => {
    const regranted = await setUp();
    const owner = sessionFor(principals.one);
    const request = {
      leaseId: "lse_again",
      model: "iPhone 16",
      platform: "ios",
      requesterId: "coordinator",
    } as const;
    const firstGrant = await regranted.daemon.dispatch("lease.request", request, owner);
    const firstSecret = await handedOverLease(regranted, firstGrant.lease.id);
    await rpc(regranted, "agent_device.lease.allocate", allocateParams(1), { token: firstSecret });
    regranted.fake.hangNextRelease();
    const firstEnd = track(
      regranted.daemon.dispatch("lease.release", { leaseId: firstGrant.lease.id }, owner),
    );
    await advance(regranted, 10_000);
    await expect.poll(() => firstEnd.done(), { timeout: 2_000 }).toBe(true);
    // why: a lease id is held for a day after its end, so the owner can ask for it again only after that.
    regranted.clock.advance(25 * 60 * 60_000);

    const secondGrant = await regranted.daemon.dispatch("lease.request", request, owner);
    const secondSecret = await handedOverLease(regranted, secondGrant.lease.id);
    const reopened = await envelopeOf(
      await rpc(regranted, "agent_device.lease.allocate", allocateParams(2), {
        token: secondSecret,
      }),
    );

    expect(reopened.result).toMatchObject({ ok: true });
    expect(opensOf(regranted, 2)).toHaveLength(1);
    await forwarded(regranted, () =>
      runCommand(regranted, "snapshot", openId(regranted, 2), {}, { token: secondSecret }),
    );
    expect(
      (
        await rpc(regranted, "agent_device.lease.allocate", allocateParams(3), {
          token: firstSecret,
        })
      ).status,
    ).toBe(401);
  });

  it("B12: the owner's release of a phone lease releases the phone daemon's lease and none on the simulator daemon", async () => {
    const phones = await setUpWithPhone();
    const phoneOwner = sessionFor(principals.one);
    const phoneGrant = await phones.daemon.dispatch(
      "lease.request",
      { physical: true, platform: "android", requesterId: "coordinator" },
      phoneOwner,
    );
    const phoneSecret = await handedOverLease(phones, phoneGrant.lease.id);
    const { platform: _android, ...phoneOpen } = allocateParams(1);
    await rpc(phones, "agent_device.lease.allocate", phoneOpen, { token: phoneSecret });
    const [phoneId] = [...phones.phone.leases.keys()];
    expect(phoneId).toMatch(/^[0-9a-f]{32}$/);

    await phones.daemon.dispatch("lease.release", { leaseId: phoneGrant.lease.id }, phoneOwner);

    await expect.poll(() => phones.phone.leases.has(phoneId as string)).toBe(false);
    expect(phones.fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);
    expect((await runCommand(phones, "snapshot", 1, {}, { token: phoneSecret })).status).toBe(401);
  });

  it("B12: a release the CLI sends by itself releases agent-device's lease and drops the front's entry on a release that ends one, leaves the simlock lease and the credential, and the next open works", async () => {
    const cases = [
      {
        name: "released",
        before: () => undefined,
        dropped: true,
      },
      {
        name: "agent-device forgot the lease",
        before: (rig: Rig) => rig.fake.restart(),
        dropped: true,
      },
      {
        name: "agent-device answers LEASE_NOT_FOUND",
        before: (rig: Rig) =>
          rig.fake.failNextRelease({
            code: "UNAUTHORIZED",
            details: { reason: "LEASE_NOT_FOUND" },
            message: "lease not found",
          }),
        dropped: true,
      },
      {
        name: "agent-device answers something that is not a reply",
        before: (rig: Rig) => rig.fake.answerNextReleaseWith(badGateway),
        dropped: false,
      },
      {
        // why: only `released` true or false says what became of the lease (S4); a success that names neither leaves it.
        name: "a success that says nothing of the lease",
        before: (rig: Rig) =>
          rig.fake.answerNextReleaseWith(
            JSON.stringify({ id: 1, jsonrpc: "2.0", result: { ok: true } }),
          ),
        dropped: false,
      },
    ] as const;
    for (const { before, dropped, name } of cases) {
      const rig = await setUp();
      const { secret } = await handedOver(rig);
      const token = { token: secret };
      const opened = await envelopeOf(await opens(rig, secret, 1));
      const { lease } = (opened.result ?? {})["data"] as { lease: { leaseId: string } };
      before(rig);

      await rpc(rig, "agent_device.lease.release", lease, token);

      // why: the CLI's release names the session behind the lease's tenant, as the open and the heartbeat do (X38).
      const sent = rig.fake.rpcRequests("agent_device.lease.release").at(-1);
      expect(sent?.tenant, name).toMatch(/^[0-9a-f]{32}$/);
      expect(sent?.params?.["session"], name).toBe(`${String(sent?.tenant)}:lease`);
      expect(await leases(rig), name).toHaveLength(1);
      const beating = await envelopeOf(await heartbeat(rig, lease.leaseId, {}, token));
      if (dropped) {
        expect(beating.error?.data, name).toMatchObject({
          code: "UNAUTHORIZED",
          details: { reason: "LEASE_NOT_FOUND" },
        });
        await nextOpenWorks(rig, secret);
      } else {
        expect(beating.result, name).toMatchObject({ ok: true });
      }
    }
  });

  it("B12: the end of a handed-over lease removes the folders behind its tenant with agent-device stopped, and another token's refused allocate naming the open's id, and the end of the lease it made, leave the open and its folders", async () => {
    const stopped = await setUp();
    const held = await handedOver(stopped);
    await opens(stopped, held.secret, 1);
    const sessions = join(dirname(stopped.stateDbPath), "agent-device", "sessions");
    const folder = join(sessions, `${opensOf(stopped, 1)[0]?.tenant}_lease`);
    await stopped.filesystem.mkdirp(folder);
    stopped.fake.setUnavailable("stopped");

    await stopped.daemon.dispatch(
      "lease.release",
      { leaseId: held.grant.lease.id },
      sessionFor(principals.one),
    );

    await expect.poll(() => stopped.filesystem.exists(folder), { timeout: 5_000 }).toBe(false);

    const rig = await setUp();
    const owned = await handedOver(rig);
    await opens(rig, owned.secret, 1);
    const attachedId = openId(rig, 1);
    const kept = join(
      dirname(rig.stateDbPath),
      "agent-device",
      "sessions",
      `${opensOf(rig, 1)[0]?.tenant}_lease`,
    );
    await rig.filesystem.mkdirp(kept);

    const clash = await envelopeOf(
      await rpc(
        rig,
        "agent_device.lease.allocate",
        { ...allocateParams(1), leaseId: attachedId },
        {
          token: secrets.two,
        },
      ),
    );
    expect(clash.error).toBeDefined();
    await sleep(50);

    expect(await leases(rig)).toHaveLength(1);
    expect(rig.fake.leases.has(attachedId)).toBe(true);
    expect(released(rig, 1)).toHaveLength(0);
    expect(await rig.filesystem.exists(kept)).toBe(true);
  });

  it("B12: the owner's release while a command runs waits for agent-device's release past 10 s, then removes the folders behind the tenant", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    await opens(rig, secret, 1);
    const attachedId = openId(rig, 1);
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    const folder = join(sessions, `${opensOf(rig, 1)[0]?.tenant}_lease`);
    await rig.filesystem.mkdirp(folder);
    rig.fake.holdCommand();
    const running = track(runCommand(rig, "snapshot", attachedId, {}, { token: secret }));
    await expect.poll(() => rig.fake.rpcRequests("agent_device.command").length).toBe(1);

    await rig.daemon.dispatch(
      "lease.release",
      { leaseId: grant.lease.id },
      sessionFor(principals.one),
    );
    await expect.poll(() => released(rig, 1).length).toBe(1);
    await advance(rig, 15_000);

    // why: nothing but leasing's own signal cuts the wait, so agent-device's release is still waiting past 10 s and the folders are still there.
    expect(rig.fake.abortedReleases).toEqual([]);
    expect(await rig.filesystem.exists(folder)).toBe(true);
    rig.fake.releaseCommand();
    await running.promise.catch(() => undefined);
    await expect.poll(() => rig.filesystem.exists(folder), { timeout: 5_000 }).toBe(false);
    expect(rig.fake.leases.has(attachedId)).toBe(false);
  });

  it("B12: the end of a handed-over lease removes the folders behind its tenant after agent-device restarted, and another lease's folders stay, as do the folders of a session named like one", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    await opens(rig, secret, 1);
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    const tenant = opensOf(rig, 1)[0]?.tenant;
    // why: a session the CLI names as another lease's folder is still `<tenant>_<name>`, so it is this lease's to remove, and the other lease's folder is not.
    const made = [join(sessions, `${tenant}_lease`), join(sessions, `${tenant}_${hex(7)}_lease`)];
    const others = [join(sessions, `${hex(7)}_lease`)];
    for (const path of [...made, ...others]) await rig.filesystem.mkdirp(path);
    rig.fake.restart();

    await rig.daemon.dispatch(
      "lease.release",
      { leaseId: grant.lease.id },
      sessionFor(principals.one),
    );

    await expect
      .poll(async () => await Promise.all(made.map((path) => rig.filesystem.exists(path))), {
        timeout: 5_000,
      })
      .toEqual([false, false]);
    expect(await rig.filesystem.exists(others[0] as string)).toBe(true);
  });

  it("B12: the end of a handed-over lease succeeds when the daemon's sessions folder is missing", async () => {
    const rig = await setUp();
    const { grant, secret } = await handedOver(rig);
    await opens(rig, secret, 1);
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    expect(await rig.filesystem.exists(sessions)).toBe(false);

    await rig.daemon.dispatch(
      "lease.release",
      { leaseId: grant.lease.id },
      sessionFor(principals.one),
    );

    await expect.poll(() => released(rig, 1).length).toBe(1);
    expect(await leases(rig)).toEqual([]);
    expect((await runCommand(rig, "snapshot", openId(rig, 1), {}, { token: secret })).status).toBe(
      401,
    );
  });

  it("B12: the worker forgets a handed-over lease's attached entry, by lease id and grant, when the lease ends, with no open after it", async () => {
    const forget = vi.spyOn(AttachedMap.prototype, "forget");
    try {
      const rig = await setUp();
      const { grant } = await handedOver(rig);
      expect(forget).not.toHaveBeenCalled();

      await rig.daemon.dispatch(
        "lease.release",
        { leaseId: grant.lease.id },
        sessionFor(principals.one),
      );

      expect(forget).toHaveBeenCalledWith(grant.lease.id, grant.lease.grantedAt);
    } finally {
      forget.mockRestore();
    }
  });

  it("B13: after a worker restart nothing is adopted, a heartbeat of the old id answers LEASE_NOT_FOUND, and an open attaches again", async () => {
    const first = await setUp();
    const { grant, secret } = await handedOver(first);
    const token = { token: secret };
    expect(
      (await envelopeOf(await rpc(first, "agent_device.lease.allocate", allocateParams(1), token)))
        .result,
    ).toMatchObject({ ok: true });
    const oldId = openId(first, 1);
    await granted(first, 3, {}, { token: secrets.one });
    const ownerAddress = first.fake.leases.get(hex(3))?.address as string;
    // why: a worker restart restarts its agent-device daemons, which keep their leases in memory.
    const rig = await first.restart(() => first.fake.restart());
    const notFound = { code: "UNAUTHORIZED", details: { reason: "LEASE_NOT_FOUND" } };

    const stale = await envelopeOf(await heartbeat(rig, oldId, {}, token));
    const snapshot = await envelopeOf(await runCommand(rig, "snapshot", oldId, {}, token));

    expect(stale.error?.data).toMatchObject(notFound);
    expect(snapshot.error?.data).toMatchObject(notFound);
    const again = await envelopeOf(
      await rpc(rig, "agent_device.lease.allocate", allocateParams(2), token),
    );
    expect(again.result).toMatchObject({ ok: true });
    expect(await leases(rig)).toHaveLength(2);
    await forwarded(rig, () => runCommand(rig, "snapshot", openId(rig, 2), {}, token));
    const address = grant.device.address as string;
    rig.fake.listDevices([{ id: address }, { id: ownerAddress }]);
    const seen = (await envelopeOf(await runCommand(rig, "devices", undefined, {}, token))).result;
    const seenData = seen?.["data"] as { devices: { id: string }[] };
    expect(seenData.devices.map(({ id }) => id)).toEqual([address]);
    const ownerUpload = await send(rig, "/upload/preflight", {
      body: "{}",
      headers: { "x-agent-device-lease-id": hex(3) },
      token: secret,
    });
    expect(ownerUpload.status).toBe(403);
    const owners = await envelopeOf(await heartbeat(rig, 3, {}, { token: secrets.one }));
    expect(owners.result).toMatchObject({ ok: true });
  });
});
