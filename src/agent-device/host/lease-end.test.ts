import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import type { EndedLease } from "../../leasing/index.js";
import { FakeAgentDevice } from "../testing.js";
import { AttachedLeases } from "./attached-lease.js";
import { AgentDeviceLeaseEnd, recordingFetch, ReleaseScopeRecord } from "./lease-end.js";

const hex = (n: number): string => n.toString(16).padStart(32, "0");
const scope = { clientId: "client-1", leaseProvider: "proxy", runId: "run-1" } as const;
const tenant = "tok_one";

function ended(n: number): EndedLease {
  return {
    deviceId: "dev_1",
    grantedAt: 1_000,
    leaseId: hex(n),
    ownerId: tenant,
    platform: "ios",
    reason: "explicit",
  };
}

function rpc(fake: FakeAgentDevice, method: string, params: Record<string, unknown>): Request {
  return new Request(`${fake.baseUrl}/rpc`, {
    // why: the proxy stamps the tenant into the params, where agent-device reads it (X40).
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method,
      params: { tenantId: tenant, ...params },
    }),
    headers: {
      authorization: `Bearer ${fake.token}`,
      "content-type": "application/json",
      "x-agent-device-tenant": tenant,
    },
    method: "POST",
  });
}

function command(fake: FakeAgentDevice, n: number, name: string, session: string): Request {
  return rpc(fake, "agent_device.command", {
    command: name,
    meta: { leaseId: hex(n), sessionIsolation: "tenant", tenantId: tenant },
    session,
  });
}

function closes(fake: FakeAgentDevice): readonly Record<string, unknown>[] {
  return fake
    .rpcRequests("agent_device.command")
    .flatMap((request) => (request.params?.["command"] === "close" ? [request.params] : []));
}

const allocateParams = (n: number) => ({
  ...scope,
  leaseId: hex(n),
  platform: "ios",
  ttlMs: 60_000,
  udid: "00000000-0000-0000-0000-000000000001",
});

function setUp() {
  const fake = new FakeAgentDevice();
  const record = new ReleaseScopeRecord();
  return {
    fake,
    leaseEnd: new AgentDeviceLeaseEnd(fake, record, {
      directory: "/sessions",
      filesystem: new MemoryFilesystem(),
    }),
    record,
    through: recordingFetch(fake, record),
  };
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the host's lease-end participant and recording wrapper", () => {
  it("the recording wrapper records the release scope from the allocate reply, and given a reply with a run ID of 129 characters or a client ID holding `/` records no entry", async () => {
    const { fake, record, through } = setUp();

    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    expect(record.get(hex(1))).toEqual({ ...scope, tenantId: tenant });

    fake.editNextAllocateReply({ runId: "r".repeat(129) });
    await through(
      rpc(fake, "agent_device.lease.allocate", { ...allocateParams(2), runId: "run-2" }),
    );
    fake.editNextAllocateReply({ clientId: "client/1" });
    await through(
      rpc(fake, "agent_device.lease.allocate", { ...allocateParams(3), runId: "run-3" }),
    );

    expect(record.get(hex(2))).toBeUndefined();
    expect(record.get(hex(3))).toBeUndefined();
  });

  it("release-all while the allocate for that lease is still in flight waits for it; when it succeeds, the participant sends the release with its scope, and an allocate reply for that lease arriving after the participant started writes nothing to the record", async () => {
    const { fake, leaseEnd, record, through } = setUp();
    fake.holdAllocate();
    const allocating = track(through(rpc(fake, "agent_device.lease.allocate", allocateParams(1))));
    await sleep(20);

    const ending = track(leaseEnd.leaseEnded(ended(1), new AbortController().signal));
    await sleep(50);

    expect(ending.done()).toBe(false);
    expect(fake.rpcRequests("agent_device.lease.release")).toEqual([]);
    fake.letAllocateGo();
    await allocating.promise;
    await ending.promise;

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect(fake.rpcRequests("agent_device.lease.release")[0]?.params).toEqual({
      ...scope,
      leaseId: hex(1),
      session: `${tenant}:lease`,
      tenantId: tenant,
    });
    expect(record.get(hex(1))).toBeUndefined();

    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    expect(record.get(hex(1))).toBeUndefined();
  });

  it("with `AgentDeviceUpstream.current()` `unavailable` (`starting`), the participant drops the entry and sends nothing", async () => {
    const { fake, leaseEnd, record, through } = setUp();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    expect(record.get(hex(1))).toBeDefined();
    fake.setUnavailable("starting");

    await leaseEnd.leaseEnded(ended(1), new AbortController().signal);

    expect(fake.rpcRequests("agent_device.lease.release")).toEqual([]);
    expect(record.get(hex(1))).toBeUndefined();
  });

  it("a lease ended with an already aborted signal, as by `nuke` or after `settle` began, sends nothing and drops the entry", async () => {
    const { fake, leaseEnd, record, through } = setUp();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    expect(record.get(hex(1))).toBeDefined();
    const signal = AbortSignal.abort();

    await leaseEnd.leaseEnded(ended(1), signal);

    expect(fake.rpcRequests("agent_device.lease.release")).toEqual([]);
    expect(record.get(hex(1))).toBeUndefined();
  });

  it("a release the agent's CLI hung up on counts as aborted even when the daemon answered it, so the participant still sends the release and the record keeps the scope until then", async () => {
    const { fake, record, through } = setUp();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    const hangUp = new AbortController();
    const release = rpc(fake, "agent_device.lease.release", { ...scope, leaseId: hex(1) });
    const body = await release.text();
    // why: this upstream ignores the hang-up and answers success, as a daemon slow to notice would.
    const deaf = {
      current: () => fake.current(),
      fetch: async (request: Request) => {
        const answer = await fake.fetch(
          new Request(request.url, { body, headers: request.headers, method: "POST" }),
        );
        hangUp.abort();
        return answer;
      },
    };
    const sending = recordingFetch(
      deaf,
      record,
    )(
      new Request(release.url, {
        body,
        headers: release.headers,
        method: "POST",
        signal: hangUp.signal,
      }),
    );
    await sending;
    await sleep(20);
    expect(record.get(hex(1))).toBeDefined();

    await new AgentDeviceLeaseEnd(fake, record, {
      directory: "/sessions",
      filesystem: new MemoryFilesystem(),
    }).leaseEnded(ended(1), new AbortController().signal);

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(2);
  });

  it("a release the agent's CLI hung up on counts as aborted at once when the daemon has not answered, so the participant does not wait for that answer", async () => {
    const { fake, record } = setUp();
    await recordingFetch(fake, record)(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    const hangUp = new AbortController();
    const release = rpc(fake, "agent_device.lease.release", { ...scope, leaseId: hex(1) });
    const body = await release.text();
    const silent = {
      current: () => fake.current(),
      fetch: () => new Promise<Response>(() => undefined),
    };
    const sending = track(
      recordingFetch(
        silent,
        record,
      )(
        new Request(release.url, {
          body,
          headers: release.headers,
          method: "POST",
          signal: hangUp.signal,
        }),
      ),
    );
    await sleep(10);
    const ending = track(
      new AgentDeviceLeaseEnd(fake, record, {
        directory: "/sessions",
        filesystem: new MemoryFilesystem(),
      }).leaseEnded(ended(1), new AbortController().signal),
    );
    await sleep(10);
    expect(ending.done()).toBe(false);
    hangUp.abort();
    await ending.promise;

    expect(sending.done()).toBe(false);
    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
  });

  it("a lease whose release agent-device answered `released: false`, its registry having lost the lease while the lease's session kept the device claim, still has that session closed at its end, so a new lease on the same device is granted", async () => {
    const { fake, leaseEnd, through } = setUp();
    fake.claimDevicesForSessions();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    await through(command(fake, 1, "snapshot", "qa-1"));
    fake.forgetLeaseKeepingSessions(hex(1));
    const answered = await through(
      rpc(fake, "agent_device.lease.release", { ...scope, leaseId: hex(1) }),
    );
    expect(await answered.json()).toMatchObject({ result: { data: { released: false } } });

    await leaseEnd.leaseEnded(ended(1), new AbortController().signal);

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(2);
    expect(closes(fake)).toEqual([
      {
        command: "close",
        flags: { session: "qa-1" },
        meta: {
          ...scope,
          leaseId: hex(1),
          sessionExplicit: true,
          sessionIsolation: "tenant",
          tenantId: tenant,
        },
        positionals: [],
        session: "qa-1",
        tenantId: tenant,
      },
    ]);
    expect(fake.sessionClaims()).toEqual([]);
    const next = await through(rpc(fake, "agent_device.lease.allocate", allocateParams(2)));
    expect(await next.json()).toMatchObject({ result: { ok: true } });
  });

  it("the agent's own release answered `released: true` ends the lease's sessions in agent-device, so the participant sends no second release and no close", async () => {
    const { fake, leaseEnd, through } = setUp();
    fake.claimDevicesForSessions();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    await through(command(fake, 1, "snapshot", "qa-1"));
    await through(rpc(fake, "agent_device.lease.release", { ...scope, leaseId: hex(1) }));

    await leaseEnd.leaseEnded(ended(1), new AbortController().signal);

    expect(fake.rpcRequests("agent_device.lease.release")).toHaveLength(1);
    expect(closes(fake)).toEqual([]);
    expect(fake.sessionClaims()).toEqual([]);
  });

  it("a participant release agent-device refuses still closes the lease's sessions, and the end still fails with the refusal", async () => {
    const { fake, leaseEnd, through } = setUp();
    fake.claimDevicesForSessions();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    await through(command(fake, 1, "snapshot", "qa-1"));
    fake.forgetLeaseKeepingSessions(hex(1));
    fake.failNextRelease({ code: "COMMAND_FAILED", message: "release failed" });

    await expect(leaseEnd.leaseEnded(ended(1), new AbortController().signal)).rejects.toThrow(
      "agent-device refused the lease release: COMMAND_FAILED",
    );

    expect(closes(fake)).toHaveLength(1);
    expect(fake.sessionClaims()).toEqual([]);
  });

  it("a lease end that cannot reach agent-device leaves the session's claim; the next allocate agent-device refuses with DEVICE_IN_USE closes that session and is sent once more, and is granted", async () => {
    const { fake, leaseEnd, through } = setUp();
    fake.claimDevicesForSessions();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    await through(command(fake, 1, "snapshot", "qa-1"));
    fake.forgetLeaseKeepingSessions(hex(1));
    fake.setUnreachable(true);
    await expect(leaseEnd.leaseEnded(ended(1), new AbortController().signal)).rejects.toThrow();
    fake.setUnreachable(false);
    expect(fake.sessionClaims()).toEqual([`${tenant}:qa-1`]);

    const next = await through(rpc(fake, "agent_device.lease.allocate", allocateParams(2)));

    expect(await next.json()).toMatchObject({ result: { ok: true } });
    expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(3);
    expect(closes(fake)).toHaveLength(1);
    expect(fake.sessionClaims()).toEqual([]);

    // why: once the stale session is closed nothing is left to retry, so a later refusal is answered as agent-device sent it.
    await through(command(fake, 2, "snapshot", "qa-2"));
    const busy = await through(
      rpc(fake, "agent_device.lease.allocate", { ...allocateParams(3), runId: "run-3" }),
    );
    expect(await busy.json()).toMatchObject({ error: { data: { code: "DEVICE_IN_USE" } } });
    expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(4);
    expect(closes(fake)).toHaveLength(1);
  });

  async function leaveStaleSession(
    fake: FakeAgentDevice,
    leaseEnd: AgentDeviceLeaseEnd,
    through: (request: Request) => Promise<Response>,
  ): Promise<void> {
    fake.claimDevicesForSessions();
    await through(rpc(fake, "agent_device.lease.allocate", allocateParams(1)));
    await through(command(fake, 1, "snapshot", "qa-1"));
    fake.forgetLeaseKeepingSessions(hex(1));
    fake.setUnreachable(true);
    await expect(leaseEnd.leaseEnded(ended(1), new AbortController().signal)).rejects.toThrow();
    fake.setUnreachable(false);
  }

  it("a lease that ends while its refused allocate is closing a stale session sends no second allocate, so agent-device is left holding no lease for it", async () => {
    const { fake, leaseEnd, record, through } = setUp();
    await leaveStaleSession(fake, leaseEnd, through);
    fake.holdCommand();
    const allocating = track(through(rpc(fake, "agent_device.lease.allocate", allocateParams(2))));
    await vi.waitFor(() => expect(closes(fake)).toHaveLength(1));

    const ending = track(leaseEnd.leaseEnded(ended(2), new AbortController().signal));
    fake.releaseCommand();
    await ending.promise;
    const answered = await allocating.promise;

    expect(await answered.json()).toMatchObject({ error: { data: { code: "DEVICE_IN_USE" } } });
    expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(2);
    expect(fake.leases.has(hex(2))).toBe(false);
    expect(record.get(hex(2))).toBeUndefined();
  });

  it("a lease that ends while its retried allocate is in flight releases what that allocate granted", async () => {
    const { fake, leaseEnd, record, through } = setUp();
    await leaveStaleSession(fake, leaseEnd, through);
    fake.holdCommand();
    const allocating = track(through(rpc(fake, "agent_device.lease.allocate", allocateParams(2))));
    await vi.waitFor(() => expect(closes(fake)).toHaveLength(1));
    fake.holdAllocate();
    fake.releaseCommand();
    await vi.waitFor(() => expect(fake.rpcRequests("agent_device.lease.allocate")).toHaveLength(3));

    const ending = track(leaseEnd.leaseEnded(ended(2), new AbortController().signal));
    fake.letAllocateGo();
    await ending.promise;
    const answered = await allocating.promise;

    expect(await answered.json()).toMatchObject({ result: { ok: true } });
    expect(
      fake
        .rpcRequests("agent_device.lease.release")
        .filter((request) => request.params?.["leaseId"] === hex(2)),
    ).toHaveLength(1);
    expect(fake.leases.has(hex(2))).toBe(false);
    expect(record.get(hex(2))).toBeUndefined();
  });

  it("fails the end of a handed-over lease when the sessions folder cannot be read for a reason other than being missing, and still drops the record's entry", async () => {
    const fake = new FakeAgentDevice();
    const record = new ReleaseScopeRecord();
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/sessions");
    filesystem.defineFailure("/sessions", "EACCES");
    const attached = new AttachedLeases(fake, new FakeClock(0), record);
    const grant = { grantedAt: 1_000, leaseId: hex(1) };
    await attached.forward(
      { ...grant, live: () => true },
      new Request(`${fake.baseUrl}/rpc`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "agent_device.lease.allocate",
          params: allocateParams(2),
        }),
        headers: { authorization: `Bearer ${fake.token}`, "content-type": "application/json" },
        method: "POST",
      }),
      (request) => fake.fetch(request),
    );
    const leaseEnd = new AgentDeviceLeaseEnd(
      fake,
      record,
      { directory: "/sessions", filesystem },
      attached,
    );

    await expect(leaseEnd.leaseEnded(ended(1), new AbortController().signal)).rejects.toMatchObject(
      { code: "EACCES" },
    );
    expect(record.get(hex(1))).toBeUndefined();
  });
});
