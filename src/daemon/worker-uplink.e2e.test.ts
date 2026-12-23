import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { fakeDeviceDataTables } from "../core/testing.js";
import type { Role, StatusGateway } from "../contract/index.js";
import { PROTOCOL_VERSION_RANGE, type ProtocolRange } from "../contract/protocol/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import type { UplinkTransportConnection } from "../ports/link/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { freeLoopbackPort } from "../test-support/loopback-port.js";
import { GatewayUplink } from "./gateway-uplink.js";
import { startDaemon } from "./main.js";
import type { DaemonServer } from "./server.js";
import { connectRetrying, noRegistry, STANDALONE_OFF, start, stopDaemons } from "./test-main.js";
import { cleanUp, openUplink, startWorker } from "./test-relay-support.js";
import { createHarness, runningDaemons, temporaryDirectories } from "./test-server.js";

const TOKEN = "slk_join-token-of-this-test";
const AHEAD: ProtocolRange = {
  max: PROTOCOL_VERSION_RANGE.max + 2,
  min: PROTOCOL_VERSION_RANGE.max + 1,
};

const servers: { readonly http: Server; readonly sockets: WebSocketServer }[] = [];

afterEach(async () => {
  await stopDaemons();
  await Promise.all(
    servers.splice(0).map(({ http, sockets }) => {
      for (const socket of sockets.clients) socket.terminate();
      http.closeAllConnections();
      return new Promise<void>((resolve) => http.close(() => resolve()));
    }),
  );
});

interface StubGateway {
  readonly url: string;
  /** why: the gateway's end of each accepted uplink, for a test that decides what the gateway says and when. */
  readonly links: GatewayEnd[];
}

class GatewayEnd {
  #nextId = 1;
  readonly #waiters = new Map<number, (frame: { readonly ok: boolean }) => void>();

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as { id: number; ok: boolean };
      this.#waiters.get(frame.id)?.(frame);
    });
  }

  call(type: string, payload: unknown): Promise<{ readonly ok: boolean }> {
    const id = this.#nextId++;
    const answer = new Promise<{ readonly ok: boolean }>((resolve) => {
      this.#waiters.set(id, resolve);
    });
    this.socket.send(`${JSON.stringify({ id, payload, type })}\n`);
    return answer;
  }

  hello(protocolRange: ProtocolRange): Promise<{ readonly ok: boolean }> {
    return this.call("hello", { clientVersion: "gateway", principal: "gw:test", protocolRange });
  }
}

/** why: a gateway that answers the dial with an HTTP status, or upgrades it and then says only what the test has it say. */
async function stubGateway(refusal?: string): Promise<StubGateway> {
  const links: GatewayEnd[] = [];
  const http = createServer();
  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (request, socket, head) => {
    if (refusal !== undefined) {
      socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => links.push(new GatewayEnd(client)));
  });
  servers.push({ http, sockets });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return { links, url: `ws://127.0.0.1:${String((http.address() as AddressInfo).port)}` };
}

async function gatewayOf(
  daemon: DaemonServer,
  role: Role = "admin",
): Promise<StatusGateway | undefined> {
  const status = await daemon.dispatch(
    "status.get",
    {},
    { manageEventSubscription: () => undefined, principal: "test", role, via: "socket" },
  );
  return status.gateway;
}

async function joinedTo(url: string) {
  return start({ configOverrides: { gateway: { token: TOKEN, url } } });
}

async function openedLink(gateway: StubGateway): Promise<GatewayEnd> {
  await expect.poll(() => gateway.links.length).toBeGreaterThan(0);
  return gateway.links[0] as GatewayEnd;
}

describe("status.get on a worker with a gateway", () => {
  it("reads refused for a 401 and a 403, unreachable for a 502 and a refused TCP connection, and incompatible for a gateway with no shared protocol version, each with a reason that holds no token", async () => {
    const incompatible = await stubGateway();
    const cases = [
      {
        state: "refused",
        says: "does not know this token",
        url: (await stubGateway("401 No")).url,
      },
      { state: "refused", says: "sign-in proxy", url: (await stubGateway("403 No")).url },
      { state: "unreachable", says: "HTTP 502", url: (await stubGateway("502 Bad")).url },
      {
        state: "unreachable",
        says: "ECONNREFUSED",
        // why: nothing may listen here, so the port is picked and left free on purpose.
        url: `ws://127.0.0.1:${String(await freeLoopbackPort())}`,
      },
      {
        state: "incompatible",
        says: `the gateway speaks protocol ${String(AHEAD.min)}-${String(AHEAD.max)} and`,
        url: incompatible.url,
      },
    ] as const;

    const workers = await Promise.all(cases.map(({ url }) => joinedTo(url)));
    const unshared = await openedLink(incompatible);
    await expect(unshared.hello(AHEAD)).resolves.toMatchObject({ ok: false });
    // why: the frozen call such a gateway may still make is answered, and must not read as joined.
    await expect(unshared.call("daemon.update", { query: true })).resolves.toMatchObject({
      ok: true,
    });

    for (const [index, { says, state }] of cases.entries()) {
      const { daemon } = workers[index] as Awaited<ReturnType<typeof joinedTo>>;
      await expect.poll(async () => (await gatewayOf(daemon))?.state).toBe(state);
      const gateway = await gatewayOf(daemon);
      expect(gateway?.reason).toContain(says);
      expect(gateway?.reason).not.toContain(TOKEN);
    }
  });

  it("reads connecting while the gateway has accepted and is silent, and after its hello, connected once its first call is answered, and connecting again when the link closes", async () => {
    const gateway = await stubGateway();
    const { daemon, sink } = await joinedTo(gateway.url);
    const link = await openedLink(gateway);
    await expect
      .poll(() => sink.records.some(({ message }) => message === "Uplink to gateway opened"))
      .toBe(true);

    expect(await gatewayOf(daemon)).toEqual({ since: 1_000, state: "connecting" });

    await expect(link.hello(PROTOCOL_VERSION_RANGE)).resolves.toMatchObject({ ok: true });
    expect(await gatewayOf(daemon)).toMatchObject({ state: "connecting" });

    await expect(link.call("no.such.call", {})).resolves.toMatchObject({ ok: false });
    expect(await gatewayOf(daemon)).toMatchObject({ state: "connecting" });

    await expect(link.call("status.get", {})).resolves.toMatchObject({ ok: true });
    await expect.poll(() => gatewayOf(daemon)).toEqual({ since: 1_000, state: "connected" });

    link.socket.close();
    await expect.poll(() => gatewayOf(daemon)).toEqual({ since: 1_000, state: "connecting" });
  });

  it("never reads connected when the gateway closes the link before its first call is answered", async () => {
    const gateway = await stubGateway();
    const { daemon } = await joinedTo(gateway.url);
    const link = await openedLink(gateway);
    await expect(link.hello(PROTOCOL_VERSION_RANGE)).resolves.toMatchObject({ ok: true });

    let closed = false;
    link.socket.once("close", () => {
      closed = true;
    });
    void link.call("status.get", {});
    link.socket.close();

    // why: the false state lasted 2 to 3 ms, so every turn of the loop is read until the link is gone and a little after.
    const seen = new Set<string | undefined>();
    for (let after = 0; after < 50; after += closed ? 1 : 0) {
      seen.add((await gatewayOf(daemon))?.state);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect([...seen]).toEqual(["connecting"]);
  });

  it("is on the answer of a worker that is still starting, with the reason for an admin session and none for an agent's or a viewer's", async () => {
    const gateway = await stubGateway("401 No");
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-gateway-state-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const filesystem = new MemoryFilesystem();
    const socketPath = resolveDaemonSocketPath(directory);
    const starting = startDaemon({
      ...hostFakes(),
      clock,
      configOverrides: { ...STANDALONE_OFF, gateway: { token: TOKEN, url: gateway.url } },
      dataDirectory: directory,
      deviceDataTables: fakeDeviceDataTables,
      drivers: [
        new FakeDriver({
          availableOsVersions: ["26.5"],
          clock,
          latencyMs: { listManaged: 30_000 },
          platform: "ios",
        }),
      ],
      filesystem,
      npm: noRegistry(),
      socketPath,
      version: "1.2.3",
    });
    void starting.catch(() => undefined);

    const read = async (credential?: string) => {
      const client = await connectRetrying(socketPath);
      try {
        await client.request("hello", {
          clientVersion: "test",
          protocolRange: PROTOCOL_VERSION_RANGE,
          ...(credential === undefined ? {} : { credential }),
        });
        return (await client.request("status.get", {})).payload as {
          readonly daemon: { readonly health: string };
          readonly gateway?: StatusGateway;
        };
      } finally {
        client.socket.end();
      }
    };
    await expect.poll(async () => (await read()).gateway?.state).toBe("refused");
    const secret = (await filesystem.readFile(join(directory, "admin.token"))).trim();
    const forAdmin = await read(secret);
    const forAgent = await read();
    clock.advance(30_000);
    const daemon = await starting;
    runningDaemons.push(daemon);

    expect(forAdmin.daemon.health).toBe("starting");
    expect(forAdmin.gateway).toEqual({
      reason:
        "the gateway does not know this token (HTTP 401); a sign-in proxy in front of the gateway can answer this too",
      since: 1_000,
      state: "refused",
    });
    expect(forAgent.gateway).toEqual({ since: 1_000, state: "refused" });
    expect(await gatewayOf(daemon, "admin")).toHaveProperty("reason");
    expect(await gatewayOf(daemon, "agent")).toEqual({ since: 1_000, state: "refused" });
    expect(await gatewayOf(daemon, "viewer")).toEqual({ since: 1_000, state: "refused" });
  });

  it("is absent on a worker with no gateway and on a gateway", async () => {
    const [worker, gateway] = await Promise.all([start(), start({ role: "gateway" })]);

    for (const { daemon } of [worker, gateway]) {
      const status = await daemon.dispatch(
        "status.get",
        {},
        { manageEventSubscription: () => undefined, principal: "t", role: "admin", via: "socket" },
      );
      expect(status.daemon.health).toBe("running");
      expect(status).not.toHaveProperty("gateway");
    }
  });
});

/** why: a transport that can still deliver what was already on its way after it closed, as a real socket can. */
class LateTransport implements UplinkTransportConnection {
  closed = false;
  readonly unsentBytes = 0;
  readonly written: string[] = [];
  readonly #data = new Set<(chunk: string) => void>();
  readonly #close = new Set<() => void>();

  say(id: number, type: string, payload: unknown): void {
    for (const listener of this.#data) listener(`${JSON.stringify({ id, payload, type })}\n`);
  }

  hello(min: number, max: number): void {
    this.say(1, "hello", { clientVersion: "gateway", protocolRange: { max, min } });
  }

  onData(listener: (chunk: string) => void): () => void {
    this.#data.add(listener);
    return () => this.#data.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.#close.add(listener);
    return () => this.#close.delete(listener);
  }

  onError(): () => void {
    return () => undefined;
  }

  onBinary(): () => void {
    return () => undefined;
  }

  onSent(): () => void {
    return () => undefined;
  }

  async write(contents: string): Promise<void> {
    this.written.push(contents);
  }

  async writeBinary(): Promise<void> {
    return undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.#close) listener();
  }
}

function lateUplink(daemon: DaemonServer, transports: LateTransport[]) {
  const clock = new FakeClock(1_000);
  const link = new GatewayUplink({
    accept: (connection, report) => daemon.acceptUplink(connection, report),
    clock,
    connector: {
      connect: async () => {
        const transport = new LateTransport();
        transports.push(transport);
        return transport;
      },
    },
    random: () => 1,
    token: TOKEN,
    url: "ws://gateway.test",
    workerId: "wrk_1",
  });
  return { clock, link };
}

// why: a race the daemon's own surface cannot force: what a link says after another has replaced it.
describe("the state of a link that was replaced", () => {
  it("a hello or an answered call that arrives late on a closed link changes nothing, neither before the next dial ends nor once another link is connected", async () => {
    const harness = await createHarness();
    const { max, min } = PROTOCOL_VERSION_RANGE;
    const transports: LateTransport[] = [];
    const { clock, link } = lateUplink(harness.daemon, transports);
    const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
    const join = async (transport: LateTransport) => {
      transport.hello(min, max);
      transport.say(2, "status.get", {});
      await expect.poll(() => link.state.current().state).toBe("connected");
    };
    link.start();
    await expect.poll(() => transports.length).toBe(1);
    const [first] = transports as [LateTransport];

    await first.close();
    first.hello(max + 1, max + 1);
    await settled();
    expect(link.state.current()).toEqual({ since: 1_000, state: "connecting" });

    clock.advance(1_000);
    await expect.poll(() => transports.length).toBe(2);
    const second = transports[1] as LateTransport;
    await settled();
    first.hello(min, max);
    first.say(2, "status.get", {});
    await settled();
    expect(link.state.current().state).toBe("connecting");

    await join(second);
    expect(link.state.current()).toEqual({ since: 2_000, state: "connected" });
    first.hello(max + 1, max + 1);
    await settled();
    expect(link.state.current()).toEqual({ since: 2_000, state: "connected" });
    await link.stop();
  });
});

describe("identity.get over a worker's uplink", () => {
  const daemons: DaemonServer[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    await cleanUp(daemons, directories);
  });

  it("identity.get answers the gateway's principal, admin and via uplink over a real uplink session", async () => {
    const fixture = await startWorker(directories, daemons, {});
    const uplink = await openUplink(fixture.worker);

    await expect(uplink.wire.call("identity.get", {})).resolves.toEqual({
      name: "gw:test",
      principal: "gw:test",
      role: "admin",
      via: "uplink",
    });
  });
});
