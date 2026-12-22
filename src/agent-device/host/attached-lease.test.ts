import { describe, expect, it } from "vitest";

import type { Identity } from "../../auth/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { RESTORE_HEADER } from "../shared/paths.js";
import { LEASE_ENDED_MESSAGE } from "../shared/replies.js";
import { FakeAgentDevice } from "../testing.js";
import { AttachedLeases } from "./attached-lease.js";
import { AgentDeviceHost } from "./host.js";
import { ReleaseScopeRecord } from "./lease-end.js";

const hex = (n: number): string => n.toString(16).padStart(32, "0");
const tenant = "tok_one.lse_1";
const hexId = /^[0-9a-f]{32}$/;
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

// why: the host's proxy stamps the tenant of the call into its params, where agent-device reads it (X40).
async function stamped(fake: FakeAgentDevice, request: Request, tenant: string): Promise<Response> {
  const body = (await request.json()) as { params: Record<string, unknown> };
  const text = JSON.stringify({ ...body, params: { ...body.params, tenantId: tenant } });
  return fake.fetch(
    new Request(request.url, { body: text, headers: request.headers, method: "POST" }),
  );
}

// why: the front's re-allocate after agent-device forgot a lease names the id it holds and carries the mark.
function reallocate(fake: FakeAgentDevice, id: string, marked: boolean): Request {
  const request = allocate(fake, 1);
  return new Request(request.url, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "agent_device.lease.allocate",
      params: { ...allocateOf(1), leaseId: id },
    }),
    headers: {
      ...Object.fromEntries(request.headers),
      ...(marked ? { [RESTORE_HEADER]: "1" } : {}),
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
      attached.forward(target, allocate(fake, n), (request, own) => stamped(fake, request, own)),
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
  readonly promise: Promise<T>;
} {
  const tracked = promise.finally(() => undefined);
  tracked.catch(() => undefined);
  return { promise: tracked };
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
        .filter((request) => String(request.params?.["udid"]).endsWith("2")),
    ).toHaveLength(0);

    // why: the registry drops a lease before its `end` runs, so an open waiting its turn reads the registry again.
    const dropped = setUp();
    dropped.fake.holdAllocate();
    const lead = track(dropped.open(1));
    await expect
      .poll(() => dropped.fake.rpcRequests("agent_device.lease.allocate"))
      .toHaveLength(1);
    const waiting = track(dropped.open(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    dropped.registry.live = false;
    dropped.fake.letAllocateGo();
    await lead.promise.catch(() => undefined);
    expect(await answered(await waiting.promise)).toEqual({
      message: LEASE_ENDED_MESSAGE,
      ok: false,
    });
    expect(
      dropped.fake
        .rpcRequests("agent_device.lease.allocate")
        .filter((request) => String(request.params?.["udid"]).endsWith("2")),
    ).toHaveLength(0);
  });

  it("sends a call that is no RPC on while the lease lives, a health probe also once it is over, and answers any other as ended after", async () => {
    const rig = setUp();
    const plain = (path: string, method = "GET"): Request =>
      new Request(`${rig.fake.baseUrl}${path}`, {
        headers: { authorization: `Bearer ${rig.fake.token}` },
        method,
      });
    const upload = (): Request => plain("/upload/preflight", "POST");
    const send = (request: Request) => rig.fake.fetch(request);
    const target = { ...granted, live: () => rig.registry.live };
    const paths = () => rig.fake.requests.map((request) => request.path);

    expect((await rig.attached.forward(target, plain("/health"), send)).status).toBe(200);
    expect((await rig.attached.forward(target, upload(), send)).status).toBe(200);
    expect(paths()).toEqual(["/health", "/upload/preflight"]);

    rig.registry.live = false;
    expect((await rig.attached.forward(target, plain("/health"), send)).status).toBe(200);
    expect(paths()).toEqual(["/health", "/upload/preflight", "/health"]);
    const ended = await rig.attached.forward(target, upload(), send);
    expect(JSON.stringify(await ended.json())).toContain(LEASE_ENDED_MESSAGE);
    expect(paths()).toEqual(["/health", "/upload/preflight", "/health"]);
  });

  it("opens under an id and a tenant of its own, 32 random hex characters each, and answers an end with the tenant its folders start with, one for each grant of a lease", async () => {
    const fake = new FakeAgentDevice();
    const attached = new AttachedLeases(fake, new FakeClock(0), new ReleaseScopeRecord());
    const send = (request: Request, own: string) => stamped(fake, request, own);
    const grants = [
      { ...granted, live: () => true },
      { ...granted, grantedAt: 2_000, live: () => true },
    ] as const;
    await attached.forward(grants[0], allocate(fake, 1), send);
    await attached.forward(grants[1], allocate(fake, 2), send);
    const opened = fake.rpcRequests("agent_device.lease.allocate");

    const ended = [
      await attached.end(grants[0], new AbortController().signal),
      await attached.end(grants[1], new AbortController().signal),
    ];

    expect(opened.map((request) => request.params?.["leaseId"])).toEqual([
      expect.stringMatching(hexId),
      expect.stringMatching(hexId),
    ]);
    expect(opened[0]?.params?.["leaseId"]).not.toBe(hex(1));
    expect(opened.map((request) => request.tenant)).toEqual(ended);
    expect(ended[0]).toMatch(hexId);
    expect(ended[0]).not.toBe(ended[1]);
  });

  it("forwards a re-allocate the front marked only when the attach is open under the id it names, answers LEASE_NOT_FOUND and sends nothing otherwise, and takes an unmarked allocate for an open", async () => {
    const rig = setUp();
    const target = { ...granted, live: () => true };
    const send = (request: Request, own: string) => stamped(rig.fake, request, own);
    const notOpen = async (id: string) =>
      (
        (await (
          await rig.attached.forward(target, reallocate(rig.fake, id, true), send)
        ).json()) as {
          error?: { data?: { details?: { reason?: string } } };
        }
      ).error?.data?.details?.reason;
    const allocates = () => rig.fake.rpcRequests("agent_device.lease.allocate").length;

    expect(await notOpen(hex(5))).toBe("LEASE_NOT_FOUND");
    expect(allocates()).toBe(0);
    await rig.open(1);
    const [held] = [...rig.fake.leases.keys()] as [string];
    expect(await notOpen(hex(5))).toBe("LEASE_NOT_FOUND");
    expect(allocates()).toBe(1);

    rig.fake.restart();
    const again = await rig.attached.forward(target, reallocate(rig.fake, held, true), send);
    expect(await answered(again)).toEqual({ ok: true });
    expect(allocates()).toBe(2);
    expect(rig.fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);

    await rig.attached.forward(target, reallocate(rig.fake, held, false), send);
    expect(allocates()).toBe(3);
    expect(rig.fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect([...rig.fake.leases.keys()]).not.toContain(held);
  });

  it("counts a release answered as an already gone lease as released, so the next open goes on, and keeps the lease when agent-device refuses the release otherwise", async () => {
    const gone = setUp();
    await gone.open(1);
    gone.fake.leases.clear();
    gone.fake.failNextRelease({
      code: "UNAUTHORIZED",
      details: { reason: "LEASE_NOT_FOUND" },
      message: "lease not found",
    });

    expect(await answered(await gone.open(2))).toEqual({ ok: true });
    expect(gone.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(2);

    const refused = setUp();
    await refused.open(1);
    refused.fake.answerNextReleaseWith("<html>bad gateway</html>");

    const answer = await answered(await refused.open(2));

    expect(answer.message).toContain(NOT_ENDED);
    expect(refused.fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
  });

  it("writes nothing to the owner's release-scope record of an id a handed-over lease's open, command and release name, while the owner's own calls are recorded", async () => {
    const fake = new FakeAgentDevice();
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
      call("agent_device.lease.allocate", {
        ...allocateOf(1),
        udid: "00000000-0000-0000-0000-000000000009",
      }),
      identity,
      tenant,
      held,
    );
    const { lease: attachedLease } = (
      (await opened.json()) as { result: { data: { lease: { leaseId: string } } } }
    ).result.data;
    await host.forward(
      call("agent_device.command", {
        command: "snapshot",
        meta: { leaseId: attachedLease.leaseId },
        session: "s1",
      }),
      identity,
      tenant,
      held,
    );
    await host.forward(
      call("agent_device.lease.release", { ...lease, leaseId: attachedLease.leaseId }),
      identity,
      tenant,
      held,
    );

    expect(attachedLease.leaseId).not.toBe(hex(1));
    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect(record.get(attachedLease.leaseId)).toBeUndefined();
    expect({ folders: record.folderNames(hex(1)), scope: record.get(hex(1)) }).toEqual(recorded);
  });

  it("refuses an open when the owner holds agent-device's lease on the handed-over lease's own id, answered and no longer waiting, and sends agent-device no allocate, though no owner allocate is waiting", async () => {
    const fake = new FakeAgentDevice();
    const record = new ReleaseScopeRecord();
    const attached = new AttachedLeases(fake, new FakeClock(0), record);
    // why: the owner's lease is named by the handed-over lease's own id, which `allocate` does not do, so its answer is tracked under that id by hand.
    await record.trackAllocate(
      granted.leaseId,
      Promise.resolve(await stamped(fake, allocate(fake, 1), tenant)),
    );
    expect(record.allocating(granted.leaseId)).toBeUndefined();
    expect(record.get(granted.leaseId)).toBeDefined();

    const response = await attached.forward(
      { ...granted, live: () => true },
      allocate(fake, 2),
      (request, own) => stamped(fake, request, own),
    );

    expect(await answered(response)).toMatchObject({ ok: false });
    expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(1);
  });

  it("uses and releases the lease an open is answered with when agent-device had made it earlier, and not the id the open sent", async () => {
    const rig = setUp();
    const earlier = hex(99);
    let sent: unknown;
    // why: an agent-device before 0.22.0 answers a new id in a live lease's scope with that lease (X31), and simlock still supports those; the fake answers as 0.22.4 does, so here the open is answered under the earlier id.
    const answer = await rig.attached.forward(
      { ...granted, live: () => true },
      allocate(rig.fake, 1),
      async (request, own) => {
        const body = (await request.json()) as { params: Record<string, unknown> };
        sent = body.params["leaseId"];
        const held = () =>
          new Request(request.url, {
            body: JSON.stringify({ ...body, params: { ...body.params, leaseId: earlier } }),
            headers: request.headers,
            method: "POST",
          });
        await stamped(rig.fake, held(), own);
        return stamped(rig.fake, held(), own);
      },
    );

    expect(sent).toEqual(expect.any(String));
    expect(sent).not.toBe(earlier);
    const reply = (await answer.json()) as { result: { data: { lease: { leaseId: string } } } };
    expect(reply.result.data.lease.leaseId).toBe(earlier);
    await rig.attached.end(granted, new AbortController().signal);
    expect(
      rig.fake
        .rpcRequests("agent_device.lease.release")
        .map((request) => request.params?.["leaseId"]),
    ).toEqual([earlier]);
    expect(rig.fake.leases.size).toBe(0);
  });

  it("keeps two grants of one lease id apart: the second grant's open releases nothing of the first, and the first grant's end releases only its own agent-device lease", async () => {
    const fake = new FakeAgentDevice();
    const attached = new AttachedLeases(fake, new FakeClock(0), new ReleaseScopeRecord());
    const send = (request: Request, own: string) => stamped(fake, request, own);
    const grants = [
      { ...granted, live: () => true },
      { ...granted, grantedAt: 2_000, live: () => true },
    ] as const;

    await attached.forward(grants[0], allocate(fake, 1), send);
    await attached.forward(grants[1], allocate(fake, 2), send);
    const [first, second] = [...fake.leases.keys()];

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(0);
    await attached.end(granted, new AbortController().signal);
    expect(
      fake.rpcRequests("agent_device.lease.release").map((request) => request.params?.["leaseId"]),
    ).toEqual([first]);
    expect([...fake.leases.keys()]).toEqual([second]);
  });
});
