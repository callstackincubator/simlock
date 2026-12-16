import { describe, expect, it } from "vitest";

import { release } from "./test-edge.js";
import {
  command,
  granted,
  hex,
  leaseTenant,
  longPrincipal,
  longSecret,
  principals,
  rpc,
  scope,
  send,
  setUp,
} from "./test-support.js";

describe("the agent-device front gives each lease its own tenant on a worker", () => {
  it("calls of two leases on one token reach agent-device as two tenants, and every call of one lease as one, though the client named another tenant", async () => {
    const rig = await setUp();
    const named = { tenantId: "someone-else" };
    const tenants = (method: string) =>
      rig.fake.rpcRequests(method).map((request) => request.tenant);
    const tenantOf = (n: number) => leaseTenant(principals.one, n);

    await granted(rig, 1, named);
    await granted(rig, 2, named);
    await rpc(rig, "agent_device.lease.heartbeat", { ...scope, leaseId: hex(1) });
    await command(rig, "snapshot", 1, {}, named);
    await command(rig, "snapshot", 2, {}, named);
    await command(rig, "snapshot", undefined, {}, named);
    await release(rig, 1);
    const named1 = { "x-agent-device-lease-id": hex(1) };
    await send(rig, "/upload/preflight", { body: "{}", headers: named1 });
    await send(rig, "/artifacts/a1", { headers: { "x-agent-device-lease-id": hex(2) } });
    await send(rig, "/upload/preflight", { body: "{}" });
    const byPath = (path: string) =>
      rig.fake.requests.filter((request) => request.path === path).map((request) => request.tenant);

    expect(byPath("/upload/preflight")).toEqual([tenantOf(1), principals.one]);
    expect(byPath("/artifacts/a1")).toEqual([tenantOf(2)]);
    expect(tenants("agent_device.lease.allocate")).toEqual([tenantOf(1), tenantOf(2)]);
    expect(tenants("agent_device.lease.heartbeat")).toEqual([tenantOf(1)]);
    expect(tenants("agent_device.command")).toEqual([tenantOf(1), tenantOf(2), principals.one]);
    expect(tenants("agent_device.lease.release")).toEqual([tenantOf(1)]);
  });

  it("an artifact download and a diagnostics `GET` reach agent-device naming the lease the client named in `x-agent-device-lease-id`, each its own of two leases on one token", async () => {
    const rig = await setUp();
    await granted(rig, 1);
    await granted(rig, 2);
    const diagnostics = `/sessions/${leaseTenant(principals.one, 1)}:s1/requests/r1/diagnostics`;

    await send(rig, "/artifacts/a2", { headers: { "x-agent-device-lease-id": hex(2) } });
    await send(rig, diagnostics, { headers: { "x-agent-device-lease-id": hex(1) } });
    const received = (path: string) =>
      rig.fake.requests
        .filter((request) => request.path === path)
        .map(({ leaseHeader, tenant }) => ({ leaseHeader, tenant }));

    expect(received("/artifacts/a2")).toEqual([
      { leaseHeader: hex(2), tenant: leaseTenant(principals.one, 2) },
    ]);
    expect(received(diagnostics)).toEqual([
      { leaseHeader: hex(1), tenant: leaseTenant(principals.one, 1) },
    ]);
  });

  it("a principal long enough to pass 128 characters gets a tenant cut with a hash that agent-device accepts, and its two leases get two tenants", async () => {
    const rig = await setUp();
    const as = { token: longSecret };

    await granted(rig, 1, {}, as);
    await granted(rig, 2, {}, as);

    const tenants = rig.fake.rpcRequests("agent_device.lease.allocate").map((r) => r.tenant);
    expect(tenants).toHaveLength(2);
    for (const tenant of tenants) expect(tenant).toMatch(/^[a-zA-Z0-9._-]{1,128}$/u);
    expect(tenants[0]).toHaveLength(128);
    expect(tenants[0]).toMatch(/^tok_5f_x{90,}/u);
    expect(tenants[0]).not.toBe(tenants[1]);
    expect(longPrincipal.length).toBeGreaterThan(128);
  });
});
