/**
 * why: P3: `WebSocketUplinkListenerFactory#handleUpgrade` reads `x-simlock-worker-id` and the
 * URI-decoded `x-simlock-worker-label` *before* `authenticate` runs -- so anyone who can reach
 * the gateway's HTTP port, with no credential at all, can make it claim an arbitrary worker id
 * and a label up to Node's header budget (~16 KB). Both reach `authenticate`'s `claimed`
 * argument regardless of the outcome, and a refusal still emits `worker.rejected` on the
 * gateway's bus with them attached (`GatewayService`/`WorkerRegistry`, exercised elsewhere) --
 * this file is the one place that can drive a real HTTP upgrade with attacker-shaped headers and
 * observe what actually reaches that boundary, unauthenticated.
 *
 * A real `http.Server` and the real `ws` library on both ends, not a hand-built
 * `IncomingMessage` -- `#handleUpgrade` is private, and a header this large or this shaped is
 * exactly the kind of thing worth proving survives an actual HTTP round trip rather than a
 * fabricated request object.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { FakeClock } from "../clock/index.js";
import { GatewayUplink } from "../../daemon/gateway-uplink.js";

import type {
  ClaimedUplinkIdentity,
  UplinkAuthOutcome,
  UplinkTransportConnection,
} from "../link/index.js";
import { UplinkError } from "../link/index.js";
import {
  UPLINK_CLOSE_TIMEOUT_MS,
  UPLINK_MAX_MESSAGE_BYTES,
  UPLINK_PING_INTERVAL_MS,
  WebSocketUplinkConnector,
  WebSocketUplinkListenerFactory,
} from "./uplink-websocket.js";

let server: Server | undefined;
const openConnections: Array<{ close(): unknown }> = [];

afterEach(async () => {
  for (const connection of openConnections.splice(0)) await connection.close();
  if (server === undefined) return;
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

async function startRefusingGateway(
  outcome: Exclude<UplinkAuthOutcome, "accept"> = "unauthenticated",
): Promise<{
  url: string;
  claims: ClaimedUplinkIdentity[];
}> {
  const claims: ClaimedUplinkIdentity[] = [];
  const factory = new WebSocketUplinkListenerFactory();
  await factory.listen({
    authenticate: (_credential, claimed): Promise<UplinkAuthOutcome> => {
      claims.push(claimed);
      return Promise.resolve(outcome);
    },
    accept: () => {
      throw new Error("this gateway never accepts");
    },
  });
  server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  factory.attach(server);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { claims, url: `ws://127.0.0.1:${port}` };
}

async function dialAndIgnoreRefusal(url: string, workerId: string, label?: string): Promise<void> {
  await new WebSocketUplinkConnector()
    .connect({ token: "irrelevant", url, workerId, ...(label === undefined ? {} : { label }) })
    .catch(() => undefined);
}

// why: `UPLINK_MAX_MESSAGE_BYTES` and `UPLINK_PING_INTERVAL_MS` are the adapter's own bounds, which the family index does not export.
describe("WebSocketUplinkListenerFactory / P3", () => {
  it("truncates an over-long claimed workerId before authenticate ever sees it", async () => {
    const { claims, url } = await startRefusingGateway();
    const longId = "w".repeat(10_000);

    await dialAndIgnoreRefusal(url, longId);

    expect(claims).toHaveLength(1);
    expect(claims[0]?.workerId).toHaveLength(128);
    expect(claims[0]?.workerId).toBe(longId.slice(0, 128));
  });

  it("truncates an over-long claimed label the same way", async () => {
    const { claims, url } = await startRefusingGateway();
    const longLabel = "mac-mini-".repeat(100);

    await dialAndIgnoreRefusal(url, "wrk_1", longLabel);

    expect(claims).toHaveLength(1);
    expect(claims[0]?.label).toHaveLength(128);
    expect(claims[0]?.label).toBe(longLabel.slice(0, 128));
  });

  it("drops a claimed label containing a control character instead of passing it through", async () => {
    const { claims, url } = await startRefusingGateway();

    // why: A worker's own label never contains one; an attacker's header can claim anything.
    await dialAndIgnoreRefusal(url, "wrk_1", "mac-mini-evil\ntitle");

    expect(claims).toHaveLength(1);
    expect(claims[0]?.label).toBeUndefined();
  });

  it("still accepts an ordinary short, printable label unchanged", async () => {
    const { claims, url } = await startRefusingGateway();

    await dialAndIgnoreRefusal(url, "wrk_1", "mac-mini-1");

    expect(claims).toHaveLength(1);
    expect(claims[0]).toEqual({ label: "mac-mini-1", workerId: "wrk_1" });
  });
});

describe("WebSocketUplinkListenerFactory refusals", () => {
  it("says what went wrong when a name with more than one address refuses the connection", async () => {
    const closed = createTcpServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    await expect(
      new WebSocketUplinkConnector().connect({
        token: "slk_x",
        url: `ws://localhost:${String(port)}`,
        workerId: "wrk_1",
      }),
    ).rejects.toMatchObject({
      code: "unreachable",
      message: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("answers 401 for an unauthenticated join, and 403 for a forbidden one or a worker-mismatch", async () => {
    for (const [outcome, status] of [
      ["unauthenticated", 401],
      ["forbidden", 403],
      ["worker-mismatch", 403],
    ] as const) {
      const { url } = await startRefusingGateway(outcome);

      await expect(
        new WebSocketUplinkConnector().connect({ token: "slk_x", url, workerId: "wrk_1" }),
        outcome,
      ).rejects.toMatchObject({
        code: "rejected",
        message: `The gateway refused the uplink with HTTP ${String(status)}`,
      });

      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
  });
});

describe("WebSocketUplinkListenerFactory client reset", () => {
  it("survives a client that resets while authenticate is pending, and never accepts it", async () => {
    let release: () => void = () => undefined;
    let authenticating: () => void = () => undefined;
    const authenticateCalled = new Promise<void>((resolve) => {
      authenticating = resolve;
    });
    const accept = vi.fn();
    const factory = new WebSocketUplinkListenerFactory();
    await factory.listen({
      authenticate: () => {
        authenticating();
        return new Promise<UplinkAuthOutcome>((resolve) => {
          release = () => resolve("accept");
        });
      },
      accept,
    });
    let upgraded: Promise<void> = Promise.resolve();
    let serverSideClosed: Promise<void> = Promise.resolve();
    server = createServer();
    server.on("upgrade", (request, socket, head: Buffer) => {
      serverSideClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      upgraded = factory.handleUpgrade(request, socket, head);
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const crashes: unknown[] = [];
    const saved = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", (error) => crashes.push(error));
    try {
      const raw = connect(port, "127.0.0.1");
      raw.on("error", () => undefined);
      raw.write(
        "GET /v1/uplink HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
          "Authorization: Bearer slk_x\r\nX-Simlock-Worker-Id: wrk_1\r\n\r\n",
      );
      await authenticateCalled;
      raw.resetAndDestroy();
      await serverSideClosed;
      release();
      await upgraded;

      expect(crashes).toEqual([]);
      expect(accept).not.toHaveBeenCalled();
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of saved) process.on("uncaughtException", listener);
    }
  });
});

async function startAcceptingGateway(): Promise<{
  url: string;
  accepted: Promise<UplinkTransportConnection>;
}> {
  let resolveAccepted: ((connection: UplinkTransportConnection) => void) | undefined;
  const accepted = new Promise<UplinkTransportConnection>((resolve) => {
    resolveAccepted = resolve;
  });
  const factory = new WebSocketUplinkListenerFactory();
  await factory.listen({
    authenticate: () => Promise.resolve("accept"),
    accept: (uplink) => {
      openConnections.push(uplink.connection);
      resolveAccepted?.(uplink.connection);
    },
  });
  server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  factory.attach(server);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { accepted, url: `ws://127.0.0.1:${port}` };
}

const dialOptions = (url: string) => ({ token: "join", url, workerId: "wrk_1" });

describe("WebSocketUplinkConnection binary messages", () => {
  it("sends writeBinary bytes as one binary message and resolves on its send callback, and at once on a closed socket", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const client = new WebSocket(`${url}/v1/uplink`, {
      headers: { authorization: "Bearer join", "x-simlock-worker-id": "wrk_1" },
    });
    openConnections.push(client);
    const messages: Array<{ binary: boolean; length: number }> = [];
    client.on("message", (data: Buffer, isBinary: boolean) =>
      messages.push({ binary: isBinary, length: data.length }),
    );
    const gateway = await accepted;

    await gateway.writeBinary(new Uint8Array(100 * 1024));
    await vi.waitFor(() => expect(messages).toEqual([{ binary: true, length: 100 * 1024 }]));
    await gateway.close();
    await gateway.writeBinary(new Uint8Array(4));

    expect(messages).toHaveLength(1);
  });

  it("delivers a received binary message to onBinary", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
    const gateway = await accepted;
    const received: number[][] = [];
    gateway.onBinary((bytes) => received.push([...bytes]));

    await worker.writeBinary(new Uint8Array([4, 5, 6]));

    await vi.waitFor(() => expect(received).toEqual([[4, 5, 6]]));
  });

  it("accepts a message of the maximum payload and closes the connection on one a byte over", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
    const gateway = await accepted;
    const sizes: number[] = [];
    gateway.onBinary((bytes) => sizes.push(bytes.length));
    const closed = vi.fn();
    gateway.onClose(closed);

    await worker.writeBinary(new Uint8Array(UPLINK_MAX_MESSAGE_BYTES));
    await vi.waitFor(() => expect(sizes).toEqual([UPLINK_MAX_MESSAGE_BYTES]));
    expect(closed).not.toHaveBeenCalled();

    await worker.writeBinary(new Uint8Array(UPLINK_MAX_MESSAGE_BYTES + 1));
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(sizes).toEqual([UPLINK_MAX_MESSAGE_BYTES]);
  });

  it("drops a binary message that arrives with no listener", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
    const gateway = await accepted;
    const text: string[] = [];
    gateway.onData((chunk) => text.push(chunk));
    await worker.writeBinary(new Uint8Array([1]));
    await worker.write("marker\n");
    await vi.waitFor(() => expect(text).toEqual(["marker\n"]));
    const received: number[][] = [];
    gateway.onBinary((bytes) => received.push([...bytes]));

    await worker.writeBinary(new Uint8Array([2]));

    await vi.waitFor(() => expect(received).toEqual([[2]]));
  });

  it("unsentBytes is 0 again and onSent has fired once a send completes", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
    await accepted;
    const onSent = vi.fn();
    worker.onSent(onSent);
    expect(worker.unsentBytes).toBe(0);

    await worker.writeBinary(new Uint8Array(16 * 1024 * 1024));

    expect(worker.unsentBytes).toBe(0);
    expect(onSent).toHaveBeenCalled();
  });

  // why: on the Windows CI runner the loopback socket takes the whole 16 MiB write at once, so the buffered amount reads 0 right after it and there is nothing to follow.
  it.skipIf(process.platform === "win32")(
    "unsentBytes counts what the socket still buffers while a send is in flight",
    async () => {
      const { accepted, url } = await startAcceptingGateway();
      const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
      await accepted;

      const write = worker.writeBinary(new Uint8Array(16 * 1024 * 1024));
      const buffered = worker.unsentBytes;
      await write;

      expect(buffered).toBeGreaterThan(0);
    },
  );

  it("onSent fires when a text send completes", async () => {
    const { accepted, url } = await startAcceptingGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(url));
    await accepted;
    const onSent = vi.fn();
    worker.onSent(onSent);

    await worker.write("hello");

    expect(onSent).toHaveBeenCalledTimes(1);
  });
});

async function startGateway(answersPings: boolean): Promise<{
  url: string;
  peers: WebSocket[];
  pings: () => number;
}> {
  const peers: WebSocket[] = [];
  let pingCount = 0;
  const wss = new WebSocketServer({ noServer: true, autoPong: answersPings });
  server = createServer();
  server.on("upgrade", (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (peer) => {
      peers.push(peer);
      openConnections.push({ close: () => peer.terminate() });
      peer.on("ping", () => {
        pingCount += 1;
        peer.send("after-pong");
      });
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    peers,
    pings: () => pingCount,
  };
}

describe("WebSocketUplinkConnector liveness", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("terminates an uplink whose gateway stops answering pings within two intervals, and GatewayUplink redials", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const gateway = await startGateway(false);
    const clock = new FakeClock();
    let accepted = 0;
    const uplink = new GatewayUplink({
      clock,
      connector: new WebSocketUplinkConnector(),
      url: gateway.url,
      token: "join",
      workerId: "wrk_1",
      accept: () => {
        accepted += 1;
      },
      backoff: { initialMs: 1_000, maxMs: 1_000, multiplier: 1 },
      random: () => 1,
    });
    uplink.start();
    await vi.waitFor(() => expect(accepted).toBe(1));
    const first = gateway.peers[0];
    const firstClosed = new Promise<void>((resolve) => first?.on("close", () => resolve()));

    await vi.advanceTimersByTimeAsync(UPLINK_PING_INTERVAL_MS);
    await vi.waitFor(() => expect(gateway.pings()).toBe(1));
    await vi.advanceTimersByTimeAsync(UPLINK_PING_INTERVAL_MS);
    const firstOutcome = await Promise.race([
      firstClosed.then(() => "closed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 1_000)),
    ]);
    expect(firstOutcome).toBe("closed");

    // why: the redial's backoff timer is armed when the worker's end sees the close, which can come after the gateway's end on Windows, and an earlier timer (the stable-connection one) is already pending; advancing again on each try reaches the backoff timer whenever it is armed.
    await vi.waitFor(() => {
      clock.advance(1_000);
      expect(accepted).toBe(2);
    });
    expect(gateway.peers).toHaveLength(2);
    await uplink.stop();
  });

  it("keeps a healthy uplink open across several ping rounds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const gateway = await startGateway(true);
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(gateway.url));
    openConnections.push(worker);
    let afterPongs = 0;
    worker.onData(() => {
      afterPongs += 1;
    });

    for (let round = 1; round <= 4; round += 1) {
      await vi.advanceTimersByTimeAsync(UPLINK_PING_INTERVAL_MS);
      await vi.waitFor(() => expect(afterPongs).toBe(round));
    }

    expect(gateway.pings()).toBe(4);
    expect(worker.closed).toBe(false);
  });
});

/** why: a peer whose process hangs: its kernel takes every byte, and nothing answers a frame, the close frame included. */
async function startSilentGateway(): Promise<{ url: string; ended: Promise<void> }> {
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  server = createServer();
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    openConnections.push({ close: () => socket.destroy() });
    socket.on("error", () => end());
    socket.on("end", () => end());
    socket.resume();
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { ended, url: `ws://127.0.0.1:${port}` };
}

describe("WebSocketUplinkConnection close", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops the socket of a peer that never answers the close, UPLINK_CLOSE_TIMEOUT_MS after it", async () => {
    const gateway = await startSilentGateway();
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(gateway.url));
    let dropped = false;
    void gateway.ended.then(() => {
      dropped = true;
    });
    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await worker.close();
    await vi.advanceTimersByTimeAsync(UPLINK_CLOSE_TIMEOUT_MS - 1);
    // why: the timers are fake but the socket is real, so a drop that came too early needs real time to reach the peer.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 100));
    expect(dropped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await gateway.ended;
  });

  it("says goodbye to a live peer, and leaves no timer that would hold the process", async () => {
    const gateway = await startGateway(true);
    const worker = await new WebSocketUplinkConnector().connect(dialOptions(gateway.url));
    const peerClosed = new Promise<void>((resolve) => {
      gateway.peers[0]?.once("close", () => resolve());
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await worker.close();

    await peerClosed;
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  });
});

describe("WebSocketUplinkConnector handshake", () => {
  it("fails the dial with an UplinkError when the server accepts TCP but never completes the handshake", async () => {
    const sockets: Array<{ destroy(): unknown }> = [];
    const silent = createTcpServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    try {
      const outcome = await Promise.race([
        new WebSocketUplinkConnector({ handshakeTimeoutMs: 100 })
          .connect(dialOptions(`ws://127.0.0.1:${port}`))
          .catch((error: unknown) => error),
        new Promise<string>((resolve) => setTimeout(() => resolve("still dialling"), 2_000)),
      ]);

      expect(outcome).toBeInstanceOf(UplinkError);
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  });
});
