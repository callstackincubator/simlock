import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  TUNNEL_MAX_DATA_BYTES,
  TUNNEL_MAX_DEVICE_PORT,
  TUNNEL_MAX_TUNNELS,
  TUNNEL_TAG,
  TUNNEL_WINDOW_BYTES,
} from "../../contract/tunnel-frames/index.js";
import { ERROR_TABLE, type SimlockErrorCode } from "../../contract/errors/index.js";
import { type ProcessHandle, ProcessSpawnError } from "../../ports/process/index.js";
import { type TcpListener, type TcpStream } from "../../ports/tcp/index.js";
import { type WebSocketClient, WebSocketRefusedError } from "../../ports/websocket/index.js";
import type { TimerHandle } from "../../ports/clock/index.js";
import { withoutFinalStop } from "../../shared/error-message/index.js";
import { commandArgs, UsageError } from "../args.js";
import { escapeControl } from "../escape.js";
import { selectOnlyLease } from "../remote-lease.js";
import { farmTokenFits } from "../../simlock-client/farm-url.js";
import { checkedFarmOrigin } from "../connect.js";
import type { CommandContext } from "../tree.js";
import type { CliEnvironment } from "../types.js";

const FORWARD_CALLER_PORT_MIN = 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const CALLER_CONNECT_TIMEOUT_MS = 5_000;
const CLOSE_NORMAL = 1000;
const WARN_EVERY_MS = 10_000;
const ADB_CONNECT_TIMEOUT_MS = 10_000;
const ADB_DISCONNECT_TIMEOUT_MS = 2_000;
const MAX_LEASE_CHARS = 256;

interface TunnelSpec {
  readonly kind: "reverse" | "forward" | "emulator";
  // why: an emulator tunnel names no device port (it names the port `adb`), so its device port is 0.
  readonly devicePort: number;
  // why: 0 is a caller port still to be picked by the OS, which only an emulator tunnel may leave open.
  readonly callerPort: number;
}

function portOf(text: string, what: string): number {
  const port = /^\d+$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > TUNNEL_MAX_DEVICE_PORT) {
    throw new UsageError(`${what} port "${text}" is not an integer from 1 to 65535`);
  }
  return port;
}

function parseEmulator(text: string): TunnelSpec {
  const colon = text.indexOf(":");
  const name = colon === -1 ? text : text.slice(0, colon);
  if (name !== "adb") throw new UsageError(`Unknown emulator port "${name}": use adb`);
  const callerText = text.slice(colon + 1);
  const callerPort = colon === -1 ? 0 : portOf(callerText, "caller");
  if (colon !== -1 && callerPort < FORWARD_CALLER_PORT_MIN) {
    throw new UsageError(
      `emulator caller port "${callerText}" is below ${String(FORWARD_CALLER_PORT_MIN)}`,
    );
  }
  return { callerPort, devicePort: 0, kind: "emulator" };
}

function parseTunnel(words: readonly string[], index: number): TunnelSpec {
  const kind = words[index] as string;
  const text = words[index + 1] ?? "";
  if (kind === "emulator") return parseEmulator(text);
  if (kind !== "reverse" && kind !== "forward") {
    throw new UsageError(`Unknown tunnel kind "${kind}": use reverse, forward or emulator`);
  }
  return parseDeviceTunnel(kind, text);
}

function parseDeviceTunnel(kind: "reverse" | "forward", text: string): TunnelSpec {
  const colon = text.indexOf(":");
  const device = colon === -1 ? text : text.slice(0, colon);
  const devicePort = portOf(device, "device");
  const callerText = colon === -1 ? device : text.slice(colon + 1);
  const callerPort = portOf(callerText, "caller");
  if (kind === "forward" && callerPort < FORWARD_CALLER_PORT_MIN) {
    throw new UsageError(
      `forward caller port "${callerText}" is below ${String(FORWARD_CALLER_PORT_MIN)}`,
    );
  }
  return { callerPort, devicePort, kind };
}

function parseTunnels(words: readonly string[]): readonly TunnelSpec[] {
  if (words.length === 0) {
    throw new UsageError("Name at least one tunnel: reverse|forward <device-port>[:<caller-port>]");
  }
  const specs: TunnelSpec[] = [];
  for (let index = 0; index < words.length; index += 2) specs.push(parseTunnel(words, index));
  if (specs.length > TUNNEL_MAX_TUNNELS)
    throw new UsageError(`At most ${String(TUNNEL_MAX_TUNNELS)} tunnels`);
  if (specs.filter(({ kind }) => kind === "emulator").length > 1) {
    throw new UsageError("Name emulator adb once");
  }
  const callerPorts = specs.map(({ callerPort }) => callerPort);
  const repeated = callerPorts.find((port, at) => callerPorts.indexOf(port) !== at);
  if (repeated !== undefined) {
    throw new UsageError(`Caller port ${String(repeated)} is named by two tunnels`);
  }
  return specs;
}

async function checkedUrl(
  text: string | undefined,
  insecure: Pick<CommandContext, "allowInsecureHttpFlag" | "allowInsecureHttpVariable">,
): Promise<string> {
  if (text === undefined || text === "") {
    throw new UsageError("No farm URL: pass --url or set SIMLOCK_URL");
  }
  return (await checkedFarmOrigin(text, insecure)).url;
}

function checkedToken(text: string | undefined): string {
  if (text === undefined || !farmTokenFits(text)) {
    throw new UsageError("No token: pass --token or set SIMLOCK_TOKEN");
  }
  return text;
}

function checkedLease(text: string | undefined): string | undefined {
  if (text !== undefined && (text === "" || text.length > MAX_LEASE_CHARS)) {
    throw new UsageError(`--lease must be 1 to ${String(MAX_LEASE_CHARS)} characters`);
  }
  return text;
}

// why: a frame's JSON body comes off the wire, so a body that does not parse is read as having no fields instead of throwing out of the socket's listener.
function payloadJson(payload: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return undefined;
  }
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

// why: one caller connection per device connection. The stream's writes are chained so bytes reach the caller's port in the order the worker sent them, and each write is followed by a CREDIT that returns its bytes to the worker's window; the caller's own bytes leave only while the worker's window for them has room.
function relayConnections(
  socket: WebSocketClient,
  environment: CliEnvironment,
  warn: (devicePort: number, callerPort: number) => void,
  warnForward: (label: string, reason: string) => void,
) {
  interface Relayed {
    readonly stream: TcpStream;
    writes: Promise<void>;
    window: number;
    wake: (() => void) | undefined;
    sentEnd: boolean;
    receivedEnd: boolean;
    // why: set on a forward connection, so the reason of a worker's reset is shown against the tunnel it belongs to.
    readonly resetLabel: string | undefined;
  }
  const streams = new Map<number, Relayed>();
  // why: a connection is dropped only when both directions have ended; one half alone leaves the other still carrying data.
  const finishIfDone = (conn: number, relayed: Relayed): void => {
    if (!relayed.sentEnd || !relayed.receivedEnd || streams.get(conn) !== relayed) return;
    streams.delete(conn);
    relayed.stream.close();
  };
  const pump = async (conn: number, relayed: Relayed): Promise<void> => {
    const reader = relayed.stream.readable.getReader();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      for (let at = 0; at < step.value.length;) {
        const size = Math.min(TUNNEL_MAX_DATA_BYTES, step.value.length - at, relayed.window);
        if (size === 0) {
          await new Promise<void>((resume) => {
            relayed.wake = resume;
          });
          continue;
        }
        if (streams.get(conn) !== relayed) return;
        relayed.window -= size;
        socket.send(encodeTunnelFrame(TUNNEL_TAG.data, conn, step.value.subarray(at, at + size)));
        at += size;
      }
    }
    if (streams.get(conn) !== relayed) return;
    socket.send(encodeTunnelFrame(TUNNEL_TAG.end, conn));
    relayed.sentEnd = true;
    finishIfDone(conn, relayed);
  };
  // why: a write the caller's port refused (it ended the connection) resets that one connection and leaves the tunnel and its other connections up.
  const failed = (conn: number, relayed: Relayed): void => {
    if (streams.get(conn) !== relayed) return;
    streams.delete(conn);
    relayed.stream.close();
    socket.send(encodeTunnelFrame(TUNNEL_TAG.reset, conn));
  };
  const grant = (conn: number, size: number): void => {
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, size);
    socket.send(encodeTunnelFrame(TUNNEL_TAG.credit, conn, credit));
  };
  const adopt = (conn: number, stream: TcpStream, resetLabel?: string): void => {
    const relayed: Relayed = {
      resetLabel,
      stream,
      receivedEnd: false,
      sentEnd: false,
      wake: undefined,
      window: TUNNEL_WINDOW_BYTES,
      writes: Promise.resolve(),
    };
    streams.set(conn, relayed);
    void pump(conn, relayed);
  };
  const openConnection = async (spec: TunnelSpec, conn: number): Promise<void> => {
    let stream: TcpStream;
    try {
      stream = await environment.tcpStreams.connect(spec.callerPort, CALLER_CONNECT_TIMEOUT_MS);
    } catch {
      warn(spec.devicePort, spec.callerPort);
      socket.send(encodeTunnelFrame(TUNNEL_TAG.reset, conn));
      return;
    }
    adopt(conn, stream);
  };
  const onFrame = (
    connection: Relayed,
    frame: { tag: number; conn: number; payload: Uint8Array },
  ): void => {
    if (frame.tag === TUNNEL_TAG.data) {
      connection.writes = connection.writes
        .then(() => connection.stream.write(frame.payload))
        .then(() => grant(frame.conn, frame.payload.length))
        .catch(() => failed(frame.conn, connection));
    } else if (frame.tag === TUNNEL_TAG.credit) {
      connection.window += new DataView(
        frame.payload.buffer,
        frame.payload.byteOffset,
        frame.payload.length,
      ).getUint32(0);
      connection.wake?.();
    } else if (frame.tag === TUNNEL_TAG.end) {
      connection.writes = connection.writes
        .then(() => {
          connection.stream.end();
          connection.receivedEnd = true;
          finishIfDone(frame.conn, connection);
        })
        .catch(() => failed(frame.conn, connection));
    } else if (frame.tag === TUNNEL_TAG.reset) {
      const reason = field(payloadJson(frame.payload), "reason");
      if (connection.resetLabel !== undefined && typeof reason === "string") {
        warnForward(connection.resetLabel, reason);
      }
      connection.stream.close();
      streams.delete(frame.conn);
    }
  };
  const handle = async (
    spec: TunnelSpec | undefined,
    frame: { tag: number; conn: number; payload: Uint8Array },
  ): Promise<void> => {
    if (frame.tag === TUNNEL_TAG.open) {
      if (spec !== undefined) await openConnection(spec, frame.conn);
      return;
    }
    const connection = streams.get(frame.conn);
    if (connection !== undefined) onFrame(connection, frame);
  };
  const closeAll = (): void => {
    const open = [...streams.values()];
    streams.clear();
    for (const { stream, wake } of open) {
      stream.close();
      wake?.();
    }
  };
  return { adopt, closeAll, handle };
}

// why: a forward listener accepts at bind, before the lease and the socket exist, so its connections wait here until READY and the command closes what is left when it ends.
interface ForwardGate {
  open: ((spec: TunnelSpec, stream: TcpStream) => void) | undefined;
  readonly held: { spec: TunnelSpec; stream: TcpStream }[];
}

const HELLO_TIMEOUT_MS = 90_000;
const SILENCE_TIMEOUT_MS = 45_000;
const CLOSE_WAIT_MS = 2_000;
const CLOSE_LEASE_ENDED = 4001;
// why: the daemon closes with the lease's 4001 for an expired identity and a refusal's 4003 for a revoked token, so the reason tells them apart.
const TOKEN_ENDED: Readonly<Record<string, string>> = {
  "identity expired": "the token expired",
  "token revoked": "the token was revoked",
};

// why: a failure here carries the worker's own code, which can be one the contract's table does not hold, so the command prints its one JSON line itself.
class TunnelFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

function disconnected(message: string): TunnelFailure {
  return new TunnelFailure("TUNNEL_DISCONNECTED", message, 1);
}

function bodyError(body: unknown): { code: string; message: string } | undefined {
  const error = field(body, "error");
  const code = field(error, "code");
  const message = field(error, "message");
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

function refusedTo(status: number, text: string, leaseId: string): TunnelFailure {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const answered = bodyError(body);
  if (answered !== undefined) {
    return new TunnelFailure(
      answered.code,
      answered.message,
      answered.code in ERROR_TABLE ? ERROR_TABLE[answered.code as SimlockErrorCode].cliExitCode : 1,
    );
  }
  return status === 404
    ? new TunnelFailure("UNKNOWN_LEASE", `Lease ${leaseId} is not known to this worker`, 1)
    : disconnected(`Lease ${leaseId}: the worker answered ${String(status)}`);
}

async function lookup(environment: CliEnvironment, url: string, token: string) {
  let answer: Awaited<ReturnType<CliEnvironment["httpJson"]["get"]>>;
  try {
    answer = await environment.httpJson.get(url, token);
  } catch {
    throw disconnected(`No answer from ${new URL(url).origin}`);
  }
  if (answer.status < 200 || answer.status > 299) {
    const failed = bodyError(answer.body);
    throw new TunnelFailure(
      failed?.code ?? "TUNNEL_DISCONNECTED",
      failed?.message ?? `The worker answered ${String(answer.status)}`,
      1,
    );
  }
  return answer;
}

async function leaseToUse(
  environment: CliEnvironment,
  base: string,
  token: string,
  lease: string | undefined,
): Promise<string> {
  if (lease !== undefined) return lease;
  const identity = await lookup(environment, `${base}/v1/identity`, token);
  const leases = await lookup(environment, `${base}/v1/leases`, token);
  const rawRole = field(identity.body, "role");
  const role = rawRole === "admin" || rawRole === "viewer" ? rawRole : "agent";
  return selectOnlyLease(
    (field(leases.body, "leases") as { id: string; requesterId: string }[] | undefined) ?? [],
    role,
  );
}

async function openSocket(
  environment: CliEnvironment,
  base: string,
  secret: string,
  leaseId: string,
): Promise<WebSocketClient> {
  try {
    return await environment.webSocket.connect(
      `${base.replace(/^http/, "ws")}/v1/leases/${encodeURIComponent(leaseId)}/tunnel`,
      {
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        headers: { authorization: `Bearer ${secret}` },
      },
    );
  } catch (error) {
    if (error instanceof WebSocketRefusedError) throw refusedTo(error.status, error.body, leaseId);
    throw disconnected(`Lease ${leaseId}: no connection to the worker`);
  }
}

function frameFailure(frame: { payload: Uint8Array }, leaseId: string): TunnelFailure {
  const refusal = payloadJson(frame.payload);
  const code = field(refusal, "code");
  const message = field(refusal, "message");
  const known =
    typeof code === "string" && code in ERROR_TABLE ? (code as SimlockErrorCode) : "TUNNEL_FAILED";
  return new TunnelFailure(
    known,
    `Lease ${leaseId}: ${typeof message === "string" ? message : "the worker refused the tunnel"}`,
    ERROR_TABLE[known].cliExitCode,
  );
}

// why: the caller's own adb is the one that lists the remote emulator, so the command runs it and not Simlock's. Its output is read as text, the lines of a fresh server's startup (`* daemon ...`) dropped; a connect that does not answer is killed after 10 s so it cannot hold the tunnel's output, and one still running when the command leaves is killed without a warning.
function callerAdb(environment: CliEnvironment) {
  let used: string | undefined;
  let target = "";
  let running: ProcessHandle | undefined;
  let leaving = false;
  const warn = (what: string): void => {
    environment.stderr.write(
      `warning: emulator adb: ${withoutFinalStop(what)}; run: adb connect ${target}\n`,
    );
  };
  const start = (args: readonly string[]): ProcessHandle | undefined => {
    const runner = environment.processRunner;
    for (const adb of used === undefined ? (environment.adbCandidates ?? ["adb"]) : [used]) {
      try {
        if (runner === undefined) return undefined;
        const handle = runner.spawn(adb, args);
        used = adb;
        return handle;
      } catch (error) {
        if (!(error instanceof ProcessSpawnError)) throw error;
      }
    }
    return undefined;
  };
  // why: a command that outlives its limit is killed, and the caller is told whether that happened.
  const waitFor = async (handle: ProcessHandle, limitMs: number) => {
    let timedOut = false;
    const timer = environment.clock.setTimer(limitMs, () => {
      timedOut = true;
      handle.kill();
    });
    const result = await handle.wait();
    environment.clock.cancel(timer);
    return { result, timedOut };
  };
  return {
    async connect(callerPort: number): Promise<void> {
      target = `127.0.0.1:${String(callerPort)}`;
      running = start(["connect", target]);
      if (running === undefined) {
        warn("adb was not found");
        return;
      }
      const { result, timedOut } = await waitFor(running, ADB_CONNECT_TIMEOUT_MS);
      if (leaving) return;
      if (timedOut) {
        warn("adb did not answer in 10 s");
        return;
      }
      const lines = `${result.stdout}\n${result.stderr}`
        .split(/\r?\n/)
        .map((text) => text.trim())
        .filter((text) => text !== "" && !text.startsWith("*"));
      if (lines.some((text) => /^(already )?connected to /.test(text))) {
        environment.stdout.write(`adb: connected to ${target}\n`);
      } else {
        warn(`adb answered: ${escapeControl(lines[0] ?? "")}`);
      }
    },
    // why: the disconnect removes the tunnel's device from the caller's adb, whatever its answer, and is bounded so a hung adb cannot hold the command's exit.
    async disconnect(): Promise<void> {
      leaving = true;
      running?.kill();
      if (used === undefined) return;
      const handle = start(["disconnect", target]);
      if (handle !== undefined) await waitFor(handle, ADB_DISCONNECT_TIMEOUT_MS);
    },
  };
}

// why: the line a tunnel prints once the worker has set it up.
function routeOf({ callerPort, devicePort, kind }: TunnelSpec): string {
  const caller = `localhost:${String(callerPort)}`;
  if (kind === "forward") return `forward ${caller} -> device:${String(devicePort)}`;
  if (kind === "emulator") return `emulator ${caller} -> emulator:adb`;
  return `reverse device:${String(devicePort)} -> ${caller}`;
}

// why: the words a tunnel is named by in a warning or a refusal; an emulator tunnel has no device port.
function tunnelLabel(spec: TunnelSpec): string {
  return spec.kind === "emulator" ? "emulator adb" : `${spec.kind} ${String(spec.devicePort)}`;
}

function serve(
  environment: CliEnvironment,
  socket: WebSocketClient,
  specs: readonly TunnelSpec[],
  gate: ForwardGate,
  leaseId: string,
  base: string,
): Promise<number> {
  const adb = callerAdb(environment);
  // why: the disconnect starts when the exit does, and the command ends when it has.
  let leaving: Promise<void> | undefined;
  const leave = (): Promise<void> => (leaving ??= adb.disconnect().catch(() => undefined));
  const warned = new Map<number, number>();
  const warnedForward = new Map<string, number>();
  const relay = relayConnections(
    socket,
    environment,
    (devicePort, callerPort) => {
      const now = environment.clock.now();
      const last = warned.get(devicePort);
      if (last !== undefined && now - last < WARN_EVERY_MS) return;
      warned.set(devicePort, now);
      environment.stderr.write(
        `reverse ${String(devicePort)}: nothing listening on localhost:${String(callerPort)}\n`,
      );
    },
    (label, reason) => {
      const now = environment.clock.now();
      const last = warnedForward.get(label);
      if (last !== undefined && now - last < WARN_EVERY_MS) return;
      warnedForward.set(label, now);
      environment.stderr.write(`warning: ${label}: ${escapeControl(reason)}\n`);
    },
  );
  let nextCallerConnection = 2;
  const announce = (spec: TunnelSpec, stream: TcpStream): void => {
    const conn = nextCallerConnection;
    nextCallerConnection += 2;
    socket.send(
      encodeTunnelFrame(
        TUNNEL_TAG.open,
        conn,
        JSON.stringify(
          spec.kind === "emulator"
            ? { kind: "emulator", emulatorPort: "adb" }
            : { devicePort: spec.devicePort, kind: "forward" },
        ),
      ),
    );
    relay.adopt(conn, stream, tunnelLabel(spec));
  };
  // why: an OPEN waits for its loopback connect, and the DATA behind it must not overtake it, so frames are handled one at a time.
  let handled = Promise.resolve();
  let socketClosed = false;
  return new Promise<number>((resolve, reject) => {
    let silence: TimerHandle | undefined;
    let finished = false;
    let stopping = false;
    let closeTimer: TimerHandle | undefined;
    const helloTimer = environment.clock.setTimer(HELLO_TIMEOUT_MS, () => {
      end(disconnected(`Lease ${leaseId}: no READY from the worker within 90 s`), true);
    });
    const heard = () => {
      if (silence !== undefined) environment.clock.cancel(silence);
      silence = environment.clock.setTimer(SILENCE_TIMEOUT_MS, () => {
        end(disconnected(`Lease ${leaseId}: nothing was heard from the worker for 45 s`), true);
      });
    };
    function end(failure: TunnelFailure | undefined, unresponsive = false): void {
      if (finished) return;
      finished = true;
      void leave();
      environment.signals.off("SIGINT", stop);
      environment.signals.off("SIGTERM", stop);
      environment.clock.cancel(helloTimer);
      if (silence !== undefined) environment.clock.cancel(silence);
      if (closeTimer !== undefined) environment.clock.cancel(closeTimer);
      gate.open = undefined;
      relay.closeAll();
      if (!socketClosed) {
        socket.close(CLOSE_NORMAL, "");
        // why: a worker that never answers the close would leave the socket holding the process open for 30 s past the bound.
        if (unresponsive) socket.terminate();
      }
      void leave().then(() => {
        if (failure === undefined) resolve(0);
        else reject(failure);
      });
    }
    function stop(): void {
      if (finished) return;
      stopping = true;
      void leave();
      closeTimer = environment.clock.setTimer(CLOSE_WAIT_MS, () => end(undefined, true));
      socket.close(CLOSE_NORMAL, "");
    }
    environment.signals.on("SIGINT", stop);
    environment.signals.on("SIGTERM", stop);
    heard();
    socket.onPing(heard);
    socket.onClose((code, reason) => {
      socketClosed = true;
      if (stopping) {
        end(undefined);
        return;
      }
      const tokenEnded = TOKEN_ENDED[reason];
      if (tokenEnded !== undefined) {
        end(
          new TunnelFailure(
            "UNAUTHENTICATED",
            `${base} closed the tunnel: ${tokenEnded}`,
            ERROR_TABLE.UNAUTHENTICATED.cliExitCode,
          ),
        );
        return;
      }
      end(
        code === CLOSE_LEASE_ENDED
          ? new TunnelFailure(
              "TUNNEL_LEASE_ENDED",
              `Lease ${leaseId} ended: ${reason}`,
              ERROR_TABLE.TUNNEL_LEASE_ENDED.cliExitCode,
            )
          : disconnected(`Lease ${leaseId}: the connection to ${base} was lost`),
      );
    });
    socket.onMessage((bytes) => {
      heard();
      const frame = decodeTunnelFrame(bytes);
      if (frame === undefined) return;
      if (frame.tag === TUNNEL_TAG.refused) {
        end(frameFailure(frame, leaseId));
        return;
      }
      if (frame.tag === TUNNEL_TAG.ready) {
        environment.clock.cancel(helloTimer);
        gate.open = announce;
        for (const { spec, stream } of gate.held.splice(0)) announce(spec, stream);
        for (const { callerPort, devicePort, kind } of specs) {
          environment.stdout.write(
            `${routeOf({ callerPort, devicePort, kind })} (lease ${escapeControl(leaseId)})\n`,
          );
          if (kind === "emulator") void adb.connect(callerPort);
        }
        return;
      }
      const opened =
        frame.tag === TUNNEL_TAG.open
          ? specs.find(
              ({ devicePort, kind }) =>
                kind === "reverse" &&
                field(payloadJson(frame.payload), "devicePort") === devicePort,
            )
          : undefined;
      handled = handled.then(() => relay.handle(opened, frame)).catch(() => undefined);
    });
    socket.send(
      encodeTunnelFrame(
        TUNNEL_TAG.hello,
        0,
        JSON.stringify({
          tunnels: specs.map((spec) =>
            spec.kind === "emulator"
              ? { kind: "emulator", emulatorPort: "adb" }
              : { devicePort: spec.devicePort, kind: spec.kind },
          ),
        }),
      ),
    );
  });
}

async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token, url } = context;
  const { help, lease, positionals } = commandArgs(argv, {
    help: { type: "boolean", short: "h" },
    lease: { type: "string" },
  });
  if (help) {
    environment.stdout.write(
      "Usage: simlock tunnel reverse|forward <device-port>[:<caller-port>] | emulator adb[:<caller-port>] [reverse|forward ...] [--lease <id>] [--url <url>]\n",
    );
    return 0;
  }
  const parsed = parseTunnels(positionals);
  const base = await checkedUrl(url, context);
  const secret = checkedToken(token ?? environment.tunnelToken);
  const named = checkedLease(typeof lease === "string" ? lease : undefined);
  const listeners: TcpListener[] = [];
  const gate: ForwardGate = { held: [], open: undefined };
  // why: a free caller port is only known once its listener is bound, so the tunnels are served with the ports they got.
  const specs: TunnelSpec[] = [];
  try {
    for (const named of parsed) {
      if (named.kind === "reverse") {
        specs.push(named);
        continue;
      }
      const listener = await environment.tcpListeners.listen(named.callerPort);
      const spec = listener === undefined ? named : { ...named, callerPort: listener.port };
      specs.push(spec);
      if (listener === undefined) {
        throw new TunnelFailure(
          "TUNNEL_CALLER_PORT_IN_USE",
          `${tunnelLabel(spec)}: localhost:${String(spec.callerPort)} is already in use`,
          ERROR_TABLE.TUNNEL_CALLER_PORT_IN_USE.cliExitCode,
        );
      }
      listener.onConnection((stream) => {
        if (gate.open === undefined) gate.held.push({ spec, stream });
        else gate.open(spec, stream);
      });
      listeners.push(listener);
    }
    const leaseId = await leaseToUse(environment, base, secret, named);
    const socket = await openSocket(environment, base, secret, leaseId);
    return await serve(environment, socket, specs, gate, leaseId, base);
  } catch (error) {
    if (!(error instanceof TunnelFailure)) throw error;
    environment.stderr.write(
      `${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`,
    );
    return error.exitCode;
  } finally {
    await Promise.all(listeners.map((listener) => listener.close()));
    for (const { stream } of gate.held.splice(0)) stream.close();
  }
}

export { run };
