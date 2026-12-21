import { describe, expect, it } from "vitest";
import { secrets, send, hex, command, tenantOf } from "./test-gateway.js";
import {
  notYoursOnGateway,
  leased,
  holderOf,
  twoLeasesOnTwoWorkers,
  addressOfLease,
  pathsReceived,
  listedNames,
} from "./test-gateway-front.js";

describe("the agent-device front, through a gateway: the lease header", { timeout: 60_000 }, () => {
  it("through the gateway, an upload preflight with the header naming the token's lease on W2 reaches W2's agent-device daemon and not W1's", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    const target = holderOf(rig, 2);
    const other = holderOf(rig, 1);
    const before = pathsReceived(other);

    const preflight = await send(rig, "/upload/preflight", { body: "{}", headers: leased(2) });

    expect(preflight.status).toBe(200);
    expect(pathsReceived(target)).toContain("/upload/preflight");
    expect(target.fake.requests.find((seen) => seen.path === "/upload/preflight")?.tenant).toBe(
      await tenantOf(target, 2),
    );
    expect(pathsReceived(other)).toEqual(before);
  });

  it("the preflight's ticket URL names the gateway's origin, its `upload.headers` carry the caller's own `authorization`, W2 received its own daemon's token in `authorization` and `x-agent-device-token` and none of the caller's credentials, and a `PUT` to it with the lease header and those headers reaches W2, and behind `x-forwarded-proto: https` the ticket URL is `https`", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    const target = holderOf(rig, 2);

    const preflight = await send(rig, "/upload/preflight", {
      body: "{}",
      headers: { ...leased(2), "x-agent-device-token": "caller-token" },
    });

    const ticket = (
      (await preflight.json()) as { upload: { url: string; headers: Record<string, string> } }
    ).upload;
    expect(ticket.url.startsWith(`${rig.origin}/v1/agent-device/upload/direct/`)).toBe(true);
    const named = (name: string) =>
      Object.entries(ticket.headers).find(([key]) => key.toLowerCase() === name)?.[1];
    expect(named("authorization")).toBe(`Bearer ${secrets.one}`);
    expect(named("x-agent-device-token")).toBe("caller-token");
    const seen = target.fake.preflightHeaders[0] ?? {};
    expect(seen["authorization"]).toBe(`Bearer ${target.fake.token}`);
    // why: the proxy sends its own daemon token in both headers, never the caller's.
    expect(seen["x-agent-device-token"]).toBe(target.fake.token);
    expect(Object.values(seen).join("\n")).not.toContain(secrets.one);
    expect(Object.values(seen).join("\n")).not.toContain("caller-token");

    const put = await fetch(ticket.url, {
      body: "artifact bytes",
      headers: { ...ticket.headers, ...leased(2) },
      method: "PUT",
    });

    expect(put.status).toBe(200);
    expect(target.fake.uploads).toEqual(["artifact bytes"]);
    expect(holderOf(rig, 1).fake.uploads).toEqual([]);

    const behindTls = await send(rig, "/upload/preflight", {
      body: "{}",
      headers: { ...leased(2), "x-forwarded-proto": "https" },
    });
    const tlsTicket = ((await behindTls.json()) as { upload: { url: string } }).upload;
    expect(tlsTicket.url.startsWith(`${rig.origin.replace("http:", "https:")}/v1/`)).toBe(true);
  });

  it("a finalize, a `POST /upload`, a `GET artifacts/<id>` and a diagnostics `GET`, each with the header, reach the lease's worker", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    const target = holderOf(rig, 2);
    const other = holderOf(rig, 1);
    const before = pathsReceived(other);

    await send(rig, "/upload/finalize", { body: "{}", headers: leased(2) });
    // why: the proxy confines diagnostics to sessions under the caller's tenant, which the gateway names.
    const tenant = target.fake.requests.at(-1)?.tenant;
    expect(tenant).toBeDefined();
    const diagnostics = `/sessions/${String(tenant)}:s1/requests/r1/diagnostics`;
    await send(rig, "/upload", { body: "{}", headers: leased(2) });
    await send(rig, "/artifacts/a.png", { headers: leased(2) });
    await send(rig, diagnostics, { headers: leased(2) });

    const paths = pathsReceived(target);
    expect(paths).toContain("/upload/finalize");
    expect(paths).toContain("/upload");
    expect(paths).toContain("/artifacts/a.png");
    expect(paths).toContain(diagnostics);
    expect(pathsReceived(other)).toEqual(before);
  });

  it("through the gateway, an artifact download and a diagnostics `GET` naming the token's lease reach its worker's agent-device naming that lease in `x-agent-device-lease-id`", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    const target = holderOf(rig, 2);
    const diagnostics = `/sessions/${await tenantOf(target, 2)}:s1/requests/r1/diagnostics`;

    await send(rig, "/artifacts/a.png", { headers: leased(2) });
    await send(rig, diagnostics, { headers: leased(2) });
    const leaseNamed = (path: string) =>
      target.fake.requests
        .filter((request) => request.path === path)
        .map((request) => request.leaseHeader);

    expect(leaseNamed("/artifacts/a.png")).toEqual([hex(2)]);
    expect(leaseNamed(diagnostics)).toEqual([hex(2)]);
  });

  it("through the gateway, a header naming another token's lease is refused `refused: lease <id> is not one of yours on this gateway` with status 403, and no agent-device daemon receives it", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    const own = await send(rig, "/upload/preflight", { body: "{}", headers: leased(2) });
    expect(own.status).toBe(200);
    const before = rig.members.map((member) => member.fake.requests.length);

    const other = await send(rig, "/upload/preflight", {
      body: "{}",
      headers: leased(2),
      token: secrets.two,
    });

    expect(other.status).toBe(403);
    expect(await other.text()).toContain(notYoursOnGateway(2));
    expect(rig.members.map((member) => member.fake.requests.length)).toEqual(before);
  });

  it("through the gateway, `/health` with a header naming another token's lease answers the proxy's health", async () => {
    const rig = await twoLeasesOnTwoWorkers();

    const health = await send(rig, "/health", { headers: leased(2), token: secrets.two });

    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ service: "agent-device-proxy" });
  });

  it("through the gateway, `devices` with leases on W1 and W2 answers both devices, each once, and no device of another token", async () => {
    const rig = await twoLeasesOnTwoWorkers();
    for (const [index, n] of [1, 2].entries()) {
      holderOf(rig, n).fake.listDevices([
        { id: addressOfLease(rig, n), name: `mine-${String(index)}` },
        { id: "another-token-device", name: "foreign" },
      ]);
    }

    expect(await listedNames(await command(rig, "devices", undefined))).toEqual([
      "mine-0",
      "mine-1",
    ]);
  });
});
