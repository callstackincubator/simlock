import { describe, expect, it } from "vitest";

import type { Identity } from "../../auth/index.js";
import { FakeClock } from "../../ports/index.js";
import { LEASE_ENDED_MESSAGE } from "../shared/replies.js";
import { FakeAgentDevice } from "../testing.js";
import { AttachedLeases } from "./attached-lease.js";
import { AgentDeviceHost } from "./host.js";
import { workerTenant } from "../shared/tenant.js";
import { ReleaseScopeRecord } from "./lease-end.js";

const hex = (n: number): string => n.toString(16).padStart(32, "0");
const tenant = "tok_one.lse_1";
const granted = { grantedAt: 1_000, leaseId: "lse_1" };
const NOT_ENDED = "could not end an earlier open on this lease; try again";

function allocateOf(n: number): Record<string, unknown> {
  return {
    clientId: "client-1",
    leaseId: hex(n),
    leaseProvider: "proxy",
    platform: "ios",
    runId: "run-1",
    ttlMs: 60_000,
    udid: "00000000-0000-0000-0000-000000000001",
  };
}

function allocate(fake: FakeAgentDevice, n: number): Request {
  return new Request(`${fake.baseUrl}/rpc`, {
    body: JSON.stringify({
      id: n,
      jsonrpc: "2.0",
      method: "agent_device.lease.allocate",
      params: { ...allocateOf(n), udid: `00000000-0000-0000-0000-00000000000${String(n)}` },
    }),
    headers: {
      authorization: `Bearer ${fake.token}`,
      "content-type": "application/json",
      "x-agent-device-tenant": tenant,
    },
    method: "POST",
  });
}

function setUp() {
  const fake = new FakeAgentDevice();
  const attached = new AttachedLeases(fake, new FakeClock(0), new ReleaseScopeRecord());
  const registry = { live: true };
  const target = { ...granted, live: () => registry.live };
  return {
    attached,
    fake,
    open: (n: number) =>
      attached.forward(target, allocate(fake, n), tenant, (request) => fake.fetch(request)),
    registry,
  };
}

async function answered(response: Response): Promise<{ ok: boolean; message?: string }> {
  const body = (await response.json()) as {
    error?: { message: string };
    result?: { ok: boolean };
  };
  return body.error === undefined
    ? { ok: body.result?.ok === true }
    : { message: body.error.message, ok: false };
}

function track<T>(promise: Promise<T>): {
  readonly done: () => boolean;
  readonly promise: Promise<T>;
} {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  return { done: () => settled, promise: tracked };
}

// why: a lease that ended between the link's check and an open's turn, and a release answered as already gone, show on no call through the front: the front's own checks answer first, so these cases drive the attach.
describe("the attach of a handed-over lease", () => {
  it("refuses an open on a lease the registry no longer holds and one queued behind another when its lease ends, and sends agent-device no allocate for either", async () => {
    const accepted = setUp();
    expect(await answered(await accepted.open(1))).toEqual({ ok: true });
    expect(accepted.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);

    const gone = setUp();
    gone.registry.live = false;
    expect(await answered(await gone.open(1))).toEqual({ message: LEASE_ENDED_MESSAGE, ok: false });
    expect(gone.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(0);

    const queued = setUp();
    queued.fake.holdAllocate();
    const first = track(queued.open(1));
    await expect.poll(() => queued.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
    const behind = track(queued.open(2));
    // why: the second open reaches the attach's queue a few microtasks after its call.
    await new Promise<void>((resolve) => setImmediate(resolve));
    queued.registry.live = false;
    const ending = queued.attached.end(granted, new AbortController().signal);
    await expect.poll(() => queued.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(2);
    queued.fake.letAllocateGo();
    await ending;
    await first.promise.catch(() => undefined);

    expect(await answered(await behind.promise)).toEqual({
      message: LEASE_ENDED_MESSAGE,
      ok: false,
    });
    expect(
      queued.fake
        .rpcRequests("agent_device.lease.allocate")
        .filter((request) => request.params?.["leaseId"] === hex(2)),
    ).toHaveLength(0);
  });

  it("names the tenant's folders of every id it held, and the bare folder of an id only when agent-device accepted or confirmed it in its current run, since a restart frees the id for another lease", async () => {
    const own = (n: number): string => `${tenant}_${hex(n)}`;
    const gone = {
      code: "UNAUTHORIZED",
      details: { reason: "LEASE_NOT_FOUND" },
      message: "lease not found",
    };
    const stale = setUp();
    await stale.open(1);
    stale.fake.restart();
    stale.fake.failNextRelease(gone);
    expect(await answered(await stale.open(2))).toEqual({ ok: true });

    const staleFolders = await stale.attached.end(granted, new AbortController().signal);

    expect(staleFolders).toEqual(expect.arrayContaining([hex(2), own(1), own(2)]));
    expect(staleFolders).not.toContain(hex(1));

    const restored = setUp();
    await restored.open(1);
    restored.fake.restart();
    // why: the front's re-allocate after a restart names the id the attach holds, and agent-device accepts it again.
    expect(await answered(await restored.open(1))).toEqual({ ok: true });

    expect(await restored.attached.end(granted, new AbortController().signal)).toContain(hex(1));

    // why: a re-allocate whose reply is lost leaves the id unconfirmed: the tenant's folders still go, the bare one stays until agent-device answers a release or heartbeat with success for it.
    const lost = async () => {
      const rig = setUp();
      await rig.open(1);
      rig.fake.restart();
      rig.fake.scriptAllocates({ lostReply: "<html>bad gateway</html>" });
      await rig.open(1);
      return rig;
    };
    const unconfirmed = await lost();
    unconfirmed.fake.failNextRelease(gone);
    const unconfirmedFolders = await unconfirmed.attached.end(
      granted,
      new AbortController().signal,
    );
    expect(unconfirmedFolders).toContain(own(1));
    expect(unconfirmedFolders).not.toContain(hex(1));

    const released = await lost();
    expect(await released.attached.end(granted, new AbortController().signal)).toContain(hex(1));

    // why: agent-device's own answer to a release of an id it does not hold is `{ok: true, released: false}`, which does not confirm the id.
    const unknown = await lost();
    unknown.fake.leases.delete(hex(1));
    const unknownFolders = await unknown.attached.end(granted, new AbortController().signal);
    expect(unknown.fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect(unknownFolders).toContain(own(1));
    expect(unknownFolders).not.toContain(hex(1));

    // why: while agent-device is not running no id is accepted or confirmed, so the bare folder stays, though the open was accepted earlier.
    const stopped = setUp();
    await stopped.open(1);
    stopped.fake.setUnavailable("stopped");
    const stoppedFolders = await stopped.attached.end(granted, new AbortController().signal);
    expect(stoppedFolders).toContain(own(1));
    expect(stoppedFolders).not.toContain(hex(1));

    const beaten = await lost();
    const heartbeat = new Request(`${beaten.fake.baseUrl}/rpc`, {
      body: JSON.stringify({
        id: 9,
        jsonrpc: "2.0",
        method: "agent_device.lease.heartbeat",
        params: { leaseId: hex(1), ttlMs: 60_000 },
      }),
      headers: {
        authorization: `Bearer ${beaten.fake.token}`,
        "content-type": "application/json",
        "x-agent-device-tenant": tenant,
      },
      method: "POST",
    });
    await beaten.attached.forward({ ...granted, live: () => true }, heartbeat, tenant, (request) =>
      beaten.fake.fetch(request),
    );
    beaten.fake.failNextRelease(gone);
    expect(await beaten.attached.end(granted, new AbortController().signal)).toContain(hex(1));
  });

  it("gives two leases whose ids and sessions spell one folder name through the tenant's escaping folders of their own, so the end of one names none of the other's", async () => {
    const fake = new FakeAgentDevice();
    const attached = new AttachedLeases(fake, new FakeClock(0), new ReleaseScopeRecord());
    const send = (request: Request) => fake.fetch(request);
    const lease = async (leaseId: string, session: string, n: number) => {
      const target = { grantedAt: 1_000, leaseId, live: () => true };
      const own = workerTenant("tok_one", leaseId);
      await attached.forward(target, allocate(fake, n), own, send);
      const command = new Request(`${fake.baseUrl}/rpc`, {
        body: JSON.stringify({
          id: 5,
          jsonrpc: "2.0",
          method: "agent_device.command",
          params: { command: "snapshot", meta: { leaseId: hex(n) }, session },
        }),
        headers: { authorization: `Bearer ${fake.token}`, "content-type": "application/json" },
        method: "POST",
      });
      await attached.forward(target, command, own, send);
      return target;
    };
    const first = await lease("ci", "5f_2_s2", 1);
    const second = await lease("ci_2", "s2", 2);

    const firstFolders = await attached.end(first, new AbortController().signal);
    const secondFolders = await attached.end(second, new AbortController().signal);

    expect(firstFolders.filter((folder) => secondFolders.includes(folder))).toEqual([]);
  });

  it("counts a release answered as an already gone lease as released, so the next open goes on, and keeps the lease when agent-device refuses the release otherwise", async () => {
    const gone = setUp();
    await gone.open(1);
    gone.fake.leases.delete(hex(1));
    gone.fake.failNextRelease({
      code: "UNAUTHORIZED",
      details: { reason: "LEASE_NOT_FOUND" },
      message: "lease not found",
    });

    expect(await answered(await gone.open(2))).toEqual({ ok: true });
    expect(gone.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(2);

    const refused = setUp();
    await refused.open(1);
    refused.fake.failNextRelease({ code: "COMMAND_FAILED", message: "release failed" });

    const answer = await answered(await refused.open(2));

    expect(answer.message).toContain(NOT_ENDED);
    expect(refused.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
  });

  it("writes nothing to the owner's release-scope record of an id a handed-over lease's open, command and release name, while the owner's own calls are recorded", async () => {
    const fake = new FakeAgentDevice();
    fake.enforceIssuedIds();
    fake.letAnyTenantRelease();
    const record = new ReleaseScopeRecord();
    const host = new AgentDeviceHost(
      fake,
      ["ios"],
      record,
      new AttachedLeases(fake, new FakeClock(0), record),
    );
    const identity: Identity = {
      ambient: false,
      name: "agent",
      principal: "tok_one",
      role: "agent",
      via: "token",
    };
    const call = (method: string, params: Record<string, unknown>): Request =>
      new Request("http://worker.test/v1/agent-device/rpc", {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    const owners = "tok_one.lse_owner";
    const lease = { clientId: "client-1", leaseProvider: "proxy", runId: "run-1" };
    const held = { ...granted, live: () => true };

    await host.forward(call("agent_device.lease.allocate", allocateOf(1)), identity, owners);
    await host.forward(
      call("agent_device.command", {
        command: "snapshot",
        meta: { leaseId: hex(1) },
        session: "s0",
      }),
      identity,
      owners,
    );
    const recorded = { folders: record.folderNames(hex(1)), scope: record.get(hex(1)) };
    expect(recorded.scope).toMatchObject({ runId: "run-1", tenantId: owners });
    expect(recorded.folders.some((name) => name.endsWith("_s0"))).toBe(true);

    const opened = await host.forward(
      call("agent_device.lease.allocate", allocateOf(1)),
      identity,
      tenant,
      held,
    );
    await host.forward(
      call("agent_device.command", {
        command: "snapshot",
        meta: { leaseId: hex(1) },
        session: "s1",
      }),
      identity,
      tenant,
      held,
    );
    await host.forward(
      call("agent_device.lease.release", { ...lease, leaseId: hex(1) }),
      identity,
      tenant,
      held,
    );

    expect(await answered(opened)).toMatchObject({ ok: false });
    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect({ folders: record.folderNames(hex(1)), scope: record.get(hex(1)) }).toEqual(recorded);
  });

  it("refuses an open when the owner holds agent-device's lease on the handed-over lease's own id, answered and no longer waiting, and sends agent-device no allocate, though no owner allocate is waiting", async () => {
    const fake = new FakeAgentDevice();
    const record = new ReleaseScopeRecord();
    const attached = new AttachedLeases(fake, new FakeClock(0), record);
    // why: the owner's lease is named by the handed-over lease's own id, which `allocate` does not do, so its answer is tracked under that id by hand.
    await record.trackAllocate(
      granted.leaseId,
      Promise.resolve(await fake.fetch(allocate(fake, 1))),
    );
    expect(record.allocating(granted.leaseId)).toBeUndefined();
    expect(record.get(granted.leaseId)).toBeDefined();

    const response = await attached.forward(
      { ...granted, live: () => true },
      allocate(fake, 2),
      tenant,
      (request) => fake.fetch(request),
    );

    expect(await answered(response)).toMatchObject({ ok: false });
    expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
  });

  it("keeps two grants of one lease id apart: the second grant's open releases nothing of the first, and the first grant's end releases only its own agent-device lease", async () => {
    const fake = new FakeAgentDevice();
    const attached = new AttachedLeases(fake, new FakeClock(0), new ReleaseScopeRecord());
    const send = (request: Request) => fake.fetch(request);
    const grants = [
      { ...granted, live: () => true },
      { ...granted, grantedAt: 2_000, live: () => true },
    ] as const;

    await attached.forward(grants[0], allocate(fake, 1), tenant, send);
    await attached.forward(grants[1], allocate(fake, 2), tenant, send);

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);
    await attached.end(granted, new AbortController().signal);
    expect(
      fake.rpcRequests("agent_device.lease.release").map((request) => request.params?.["leaseId"]),
    ).toEqual([hex(1)]);
    expect([...fake.leases.keys()]).toEqual([hex(2)]);
  });
});
