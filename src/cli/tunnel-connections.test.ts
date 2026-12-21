import { describe, expect, it, vi } from "vitest";
import { TUNNEL_TAG, encodeTunnelFrame } from "../contract/tunnel-frames/index.js";
import { WebSocketRefusedError } from "../ports/websocket/index.js";
import { ENV, READY, command, errorBody, line, open, refusedFrame, settle } from "./test-tunnel.js";

async function started(argv: readonly string[]) {
  const cli = command(ENV);
  const exit = cli.run(["tunnel", ...argv, "--lease", "L1"]);
  await vi.waitFor(() => expect(cli.webSocket.connections).toHaveLength(1));
  const peer = cli.webSocket.connections[0]?.peer;
  if (peer === undefined) throw new Error("no socket");
  peer.receive(READY);
  return { cli, exit, peer };
}

async function withLocalConnection(
  cli: ReturnType<typeof command>,
  peer: { receive(bytes: Uint8Array): void },
  devicePort: number,
) {
  const before = cli.tcpStreams.connections.length;
  peer.receive(open(1 + 2 * before, devicePort));
  await vi.waitFor(() => expect(cli.tcpStreams.connections).toHaveLength(before + 1));
  const local = cli.tcpStreams.connections[before]?.peer;
  if (local === undefined) throw new Error("no local connection");
  expect(local.closed).toBe(false);
  return local;
}

async function upgradeRefusals(): Promise<void> {
  const upgrades: readonly {
    readonly refusal: WebSocketRefusedError;
    readonly exit?: number;
    readonly code: string;
    readonly message: string;
  }[] = [
    {
      code: "UNAUTHENTICATED",
      message: "No valid token",
      refusal: new WebSocketRefusedError(
        401,
        JSON.stringify(errorBody("UNAUTHENTICATED", "No valid token")),
      ),
    },
    {
      code: "UNKNOWN_LEASE",
      message: "Unknown lease L1",
      refusal: new WebSocketRefusedError(
        404,
        JSON.stringify(errorBody("UNKNOWN_LEASE", "Unknown lease L1")),
      ),
    },
    {
      code: "TUNNEL_UNAVAILABLE",
      message: "Tunnels are off",
      refusal: new WebSocketRefusedError(
        503,
        JSON.stringify(errorBody("TUNNEL_UNAVAILABLE", "Tunnels are off")),
      ),
    },
    {
      code: "UNKNOWN_LEASE",
      message: "Lease L1 is not known to this worker",
      refusal: new WebSocketRefusedError(404, "Not Found"),
    },
    {
      code: "BAD_REQUEST",
      exit: 2,
      message: "Bad upgrade",
      refusal: new WebSocketRefusedError(
        400,
        JSON.stringify(errorBody("BAD_REQUEST", "Bad upgrade")),
      ),
    },
    {
      code: "TUNNEL_DISCONNECTED",
      message: "Lease L1: the worker answered 502",
      refusal: new WebSocketRefusedError(502, "<html>Bad Gateway</html>"),
    },
  ];
  for (const { code, exit, message, refusal } of upgrades) {
    const cli = command(ENV);
    cli.webSocket.failure = refusal;
    expect(await cli.run(["tunnel", "reverse", "5173", "--lease", "L1"])).toBe(exit ?? 1);
    expect(line(cli)).toEqual(errorBody(code, message));
  }
}

async function lookupFailures(): Promise<void> {
  const lookups: readonly {
    readonly identity?: { status: number; body: unknown };
    readonly code: string;
    readonly message: string;
  }[] = [
    {
      code: "UNAUTHENTICATED",
      identity: { body: errorBody("UNAUTHENTICATED", "No valid token"), status: 401 },
      message: "No valid token",
    },
    {
      code: "FORBIDDEN",
      identity: { body: errorBody("FORBIDDEN", "Not allowed"), status: 403 },
      message: "Not allowed",
    },
    {
      code: "TUNNEL_DISCONNECTED",
      identity: { body: undefined, status: 502 },
      message: "The worker answered 502",
    },
    {
      code: "TUNNEL_DISCONNECTED",
      message: "No answer from http://127.0.0.1:7300",
    },
  ];
  for (const { code, identity, message } of lookups) {
    const cli = command(ENV);
    if (identity !== undefined)
      cli.httpJson.answers.set("http://127.0.0.1:7300/v1/identity", identity);
    expect(await cli.run(["tunnel", "reverse", "5173"])).toBe(1);
    expect(line(cli)).toEqual(errorBody(code, message));
    expect(cli.webSocket.connections).toEqual([]);
  }
}

async function refusalFrame(): Promise<void> {
  const refused = await started(["reverse", "80"]);
  const refusedLocal = await withLocalConnection(refused.cli, refused.peer, 80);
  refused.peer.receive(refusedFrame("TUNNEL_BAD_PORT", "Device port 80 is below 1024"));
  expect(await refused.exit).toBe(1);
  expect(refusedLocal.closed).toBe(true);
  expect(refused.peer.closedWith?.code).toBe(1000);
  expect(refused.cli.clock.pendingTimerCount).toBe(0);
  expect(line(refused.cli)).toEqual(
    errorBody("TUNNEL_BAD_PORT", "Lease L1: Device port 80 is below 1024"),
  );
  const unknown = await started(["reverse", "5173"]);
  unknown.peer.receive(refusedFrame("NOT_A_CODE", "something new"));
  expect(await unknown.exit).toBe(1);
  expect(line(unknown.cli)).toEqual(errorBody("TUNNEL_FAILED", "Lease L1: something new"));
  const garbled = await started(["reverse", "5173"]);
  garbled.peer.receive(open(1, 7000));
  garbled.peer.receive(encodeTunnelFrame(TUNNEL_TAG.open, 3, "not json"));
  garbled.peer.receive(encodeTunnelFrame(TUNNEL_TAG.refused, 0, "not json"));
  expect(await garbled.exit).toBe(1);
  expect(line(garbled.cli)).toEqual(
    errorBody("TUNNEL_FAILED", "Lease L1: the worker refused the tunnel"),
  );
  expect(garbled.cli.tcpStreams.connections).toEqual([]);
}

async function lossesOfTheSocket(): Promise<void> {
  const losses: readonly {
    readonly drop: [number, string];
    readonly exit: number;
    readonly error: unknown;
  }[] = [
    {
      drop: [4001, "device released"],
      error: errorBody("TUNNEL_LEASE_ENDED", "Lease L1 ended: device released"),
      exit: 14,
    },
    ...[1011, 1001, 1006].map((code) => ({
      drop: [code, ""] as [number, string],
      error: errorBody(
        "TUNNEL_DISCONNECTED",
        `Lease L1: the connection to ${ENV.SIMLOCK_URL} was lost`,
      ),
      exit: 1,
    })),
  ];
  for (const { drop, error, exit } of losses) {
    const lost = await started(["reverse", "5173"]);
    const lostLocal = await withLocalConnection(lost.cli, lost.peer, 5173);
    lost.peer.dropped(...drop);
    expect(await lost.exit).toBe(exit);
    expect(lostLocal.closed).toBe(true);
    expect(lost.cli.clock.pendingTimerCount).toBe(0);
    expect(line(lost.cli)).toEqual(error);
  }
}

async function silentSocket(): Promise<void> {
  const silent = await started(["reverse", "5173"]);
  silent.cli.clock.advance(30_000);
  silent.peer.ping();
  silent.cli.clock.advance(44_999);
  await settle();
  expect(silent.cli.err).toEqual([]);
  const silentLocal = await withLocalConnection(silent.cli, silent.peer, 5173);
  silent.cli.clock.advance(44_999);
  await settle();
  expect(silent.cli.err).toEqual([]);
  silent.cli.clock.advance(1);
  await settle();
  expect(silent.cli.err).toHaveLength(1);
  expect(await silent.exit).toBe(1);
  expect(silentLocal.closed).toBe(true);
  expect(silent.peer.closedWith?.code).toBe(1000);
  expect(silent.peer.terminated).toBe(true);
  expect(silent.cli.clock.pendingTimerCount).toBe(0);
  expect(line(silent.cli)).toEqual(
    errorBody("TUNNEL_DISCONNECTED", "Lease L1: nothing was heard from the worker for 45 s"),
  );
}

async function noReadySocket(): Promise<void> {
  const noReady = command(ENV);
  const noReadyExit = noReady.run(["tunnel", "reverse", "5173", "--lease", "L1"]);
  await vi.waitFor(() => expect(noReady.webSocket.connections).toHaveLength(1));
  const quietPeer = noReady.webSocket.connections[0]?.peer;
  for (let at = 0; at < 89_999; at += 15_000) {
    noReady.clock.advance(Math.min(15_000, 89_999 - at));
    quietPeer?.ping();
  }
  await settle();
  expect(noReady.err).toEqual([]);
  noReady.clock.advance(1);
  await settle();
  expect(noReady.err).toHaveLength(1);
  expect(await noReadyExit).toBe(1);
  expect(quietPeer?.closedWith?.code).toBe(1000);
  expect(quietPeer?.terminated).toBe(true);
  expect(noReady.clock.pendingTimerCount).toBe(0);
  expect(line(noReady)).toEqual(
    errorBody("TUNNEL_DISCONNECTED", "Lease L1: no READY from the worker within 90 s"),
  );
}

async function ctrlC(): Promise<void> {
  const idle = await started(["reverse", "5173"]);
  for (let at = 0; at < 90_000; at += 15_000) {
    idle.cli.clock.advance(15_000);
    idle.peer.ping();
  }
  await settle();
  expect(idle.cli.err).toEqual([]);
  expect(idle.peer.closedWith).toBeUndefined();
  const idleLocal = await withLocalConnection(idle.cli, idle.peer, 5173);
  idle.peer.silentOnClose = true;
  idle.cli.signals.emit("SIGINT");
  expect(idle.peer.closedWith?.code).toBe(1000);
  let settled = false;
  void idle.exit.then(() => {
    settled = true;
  });
  idle.cli.clock.advance(1_999);
  await settle();
  expect(settled).toBe(false);
  idle.cli.clock.advance(1);
  await settle();
  expect(settled).toBe(true);
  expect(await idle.exit).toBe(0);
  expect(idleLocal.closed).toBe(true);
  expect(idle.peer.terminated).toBe(true);
  expect(idle.cli.clock.pendingTimerCount).toBe(0);
}

async function sigterm(): Promise<void> {
  const term = await started(["reverse", "5173"]);
  const termLocal = await withLocalConnection(term.cli, term.peer, 5173);
  term.cli.signals.emit("SIGTERM");
  expect(term.peer.closedWith?.code).toBe(1000);
  expect(await term.exit).toBe(0);
  expect(termLocal.closed).toBe(true);
  expect(term.cli.clock.pendingTimerCount).toBe(0);
}

describe("simlock tunnel that is refused or loses its worker", () => {
  it("exits with the worker's code and one JSON line, and a Ctrl-C closes and waits at most 2 s", async () => {
    await upgradeRefusals();
    await lookupFailures();
    await refusalFrame();
    await lossesOfTheSocket();
    await silentSocket();
    await noReadySocket();
    await ctrlC();
    await sigterm();
  });
});
