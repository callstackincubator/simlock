import {
  DeviceTcpError,
  type DeviceReverse,
  type DeviceTcp,
} from "../../../../driver-api/io/tcp/index.js";
import {
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
} from "../../../../driver-api/index.js";
import type { Clock, TimerHandle } from "../../../../ports/clock/index.js";
import type {
  LoopbackHost,
  TcpListener,
  TcpListenerFactory,
  TcpProbe,
  TcpStream,
  TcpStreamConnector,
} from "../../../../ports/tcp/index.js";
import type { ProcessResult, ProcessRunner } from "../../../../ports/process/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import { JailGrantError, type JailGrants } from "./jail-grants.js";

interface SandboxTunnels {
  readonly grants: JailGrants;
  readonly reversePorts: readonly number[];
  readonly rootPid: (udid: string) => number | undefined;
}

export interface IosDeviceTcpOptions {
  readonly clock: Clock;
  readonly connector: TcpStreamConnector;
  readonly listeners: TcpListenerFactory;
  readonly probe: TcpProbe;
  readonly runner: ProcessRunner;
  readonly sandbox?: SandboxTunnels;
}

// why: the driver offers tunnels only when the daemon gave it all three ports.
export function createIosDeviceTcpFor(
  options: {
    readonly clock: Clock;
    readonly processRunner: ProcessRunner;
    readonly tcpListener?: TcpListenerFactory;
    readonly tcpProbe?: TcpProbe;
    readonly tcpStreamConnector?: TcpStreamConnector;
  },
  sandbox?: SandboxTunnels,
): DeviceTcp | undefined {
  const { tcpListener, tcpProbe, tcpStreamConnector } = options;
  if (tcpListener === undefined || tcpProbe === undefined || tcpStreamConnector === undefined) {
    return undefined;
  }
  return createIosDeviceTcp({
    clock: options.clock,
    connector: tcpStreamConnector,
    listeners: tcpListener,
    probe: tcpProbe,
    runner: options.processRunner,
    ...(sandbox === undefined ? {} : { sandbox }),
  });
}

type Target = VirtualDriverDevice | PhysicalDriverDevice;

const LOOKUP_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 5_000;
const MESSAGE_LIMIT = 200;
const LOOPBACKS: readonly LoopbackHost[] = ["127.0.0.1", "::1"];

// why: a simulator's processes are the only ones whose environment names its UDID, so the udid is the lease's identity on the worker's loopback.
function udidOf(device: Target): string {
  const data = device.driverData;
  if (
    typeof data === "object" &&
    data !== null &&
    "udid" in data &&
    typeof data.udid === "string"
  ) {
    return data.udid;
  }
  throw new DeviceTcpError("TUNNEL_FAILED", `device ${device.deviceId} has no simulator UDID`);
}

interface Listener {
  readonly pid: number;
  readonly addresses: ReadonlySet<string>;
}

function cut(message: string): string {
  return message.length > MESSAGE_LIMIT ? message.slice(0, MESSAGE_LIMIT) : message;
}

// why: `lsof -Fpn` prints `p<pid>` then an `n<address>:<port>` per socket; `*` is every interface, `[::1]` and `127.0.0.1` the loopbacks, anything else is not reachable through a loopback connect.
function parseListeners(output: string): Listener[] | undefined {
  const listeners: { pid: number; addresses: Set<string> }[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line === "") continue;
    const field = line.slice(1);
    if (line.startsWith("p")) {
      listeners.push({ addresses: new Set(), pid: Number(field) });
    } else if (line.startsWith("n")) {
      const current = listeners.at(-1);
      if (current === undefined) return undefined;
      const address = field.slice(0, field.lastIndexOf(":"));
      current.addresses.add(address === "[::1]" ? "::1" : address);
    }
  }
  return listeners.length === 0 || listeners.some(({ pid }) => !Number.isInteger(pid))
    ? undefined
    : listeners;
}

// why: a grant the jail did not apply is a failed tunnel; the grants have already let go of its hold, so a late one leaves no port open for a tunnel that was refused.
async function grantOrRefuse(grants: JailGrants, udid: string, port: number): Promise<void> {
  try {
    await grants.grantPort(udid, port);
  } catch (error) {
    if (!(error instanceof JailGrantError)) throw error;
    throw new DeviceTcpError("TUNNEL_FAILED", `reverse ${String(port)}: ${cut(error.message)}`);
  }
}

// why: `lsof -Fpn` names each socket `<local>-><remote>`; the pids whose socket's local end is the peer's own address and port are the processes that opened the connection, never the worker's end of it.
function openersOf(output: string, peer: { address: string; port: number }): number[] {
  const local = `${peer.address.includes(":") ? `[${peer.address}]` : peer.address}:${String(peer.port)}->`;
  const pids = new Set<number>();
  let current: number | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n") && line.slice(1).startsWith(local) && current !== undefined) {
      pids.add(current);
    }
  }
  return [...pids].filter((pid) => Number.isInteger(pid));
}

// why: `ps -axo pid=,ppid=` is one snapshot of every parent, so the chain is walked in memory; a loop in it ends at the first pid seen twice.
function descendsFrom(table: string, pid: number, root: number): boolean {
  const parents = new Map<number, number>();
  for (const line of table.split(/\r?\n/)) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child !== undefined && parent !== undefined) parents.set(child, parent);
  }
  const seen = new Set<number>();
  for (let at: number | undefined = pid; at !== undefined && !seen.has(at); at = parents.get(at)) {
    if (at === root) return true;
    seen.add(at);
  }
  return false;
}

function refuseUnlisted(sandbox: SandboxTunnels, devicePort: number): void {
  if (sandbox.reversePorts.includes(devicePort)) return;
  throw new DeviceTcpError(
    "TUNNEL_PORT_NOT_ALLOWED",
    `reverse ${String(devicePort)}: this worker's sandbox opens only the ports in ios.sandbox.reversePorts (${sandbox.reversePorts.join(", ")})`,
  );
}

function handOn(stream: TcpStream, accept: ((stream: TcpStream) => void) | undefined): void {
  if (accept === undefined) stream.close();
  else accept(stream);
}

export function createIosDeviceTcp(options: IosDeviceTcpOptions): DeviceTcp {
  const nothingListens = (port: number) =>
    new DeviceTcpError(
      "TUNNEL_FAILED",
      `nothing on the lease's simulator listens on port ${String(port)}`,
    );

  // why: a lookup that cannot start (`ProcessSpawnError`) is reported as the owner check failing, like one that exits non-zero.
  async function lookup(command: string, args: readonly string[]): Promise<ProcessResult> {
    try {
      return await options.runner.run(command, args, { timeoutMs: LOOKUP_TIMEOUT_MS });
    } catch (error) {
      throw new DeviceTcpError(
        "TUNNEL_FAILED",
        `could not check the port's owner: ${cut(errorMessage(error))}`,
      );
    }
  }

  async function listenersOn(port: number): Promise<Listener[]> {
    const result = await lookup("lsof", ["-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN", "-Fpn"]);
    if (result.code === 1 && result.stdout.trim() === "") return [];
    const parsed = result.code === 0 ? parseListeners(result.stdout) : undefined;
    if (parsed === undefined) {
      const reason = result.code === 0 ? "unparsable output" : result.stderr.trim().split("\n")[0];
      throw new DeviceTcpError(
        "TUNNEL_FAILED",
        `could not check the port's owner: ${cut(reason ?? "")}`,
      );
    }
    return parsed;
  }

  // why: ADR 0103 §6: on a sandboxed worker the lease's processes are those under its root `launchd_sim`, found by the process tree, since a process's environment is its own to write.
  async function underRoot(pids: readonly number[], root: number): Promise<boolean> {
    if (pids.length === 0) return false;
    const table = await lookup("ps", ["-axo", "pid=,ppid="]);
    return table.code === 0 && pids.some((pid) => descendsFrom(table.stdout, pid, root));
  }

  async function connectionIsOwned(
    peer: TcpStream["peer"],
    root: number | undefined,
  ): Promise<boolean> {
    if (peer === undefined || root === undefined) return false;
    try {
      const result = await lookup("lsof", ["-nP", "-a", `-iTCP:${String(peer.port)}`, "-Fpn"]);
      return result.code === 0 && (await underRoot(openersOf(result.stdout, peer), root));
    } catch {
      return false;
    }
  }

  async function holdsUdid(pid: number, udid: string): Promise<boolean> {
    const result = await lookup("ps", ["eww", "-p", String(pid)]);
    return result.code === 0 && result.stdout.split(/\s+/).includes(`SIMULATOR_UDID=${udid}`);
  }

  // why: a loopback connect reaches the most specific bind, so an address is dialled only when no other process holds it more specifically than the lease's own.
  function dialAddresses(listeners: readonly Listener[], leasePids: ReadonlySet<number>) {
    const lease = listeners.filter(({ pid }) => leasePids.has(pid));
    const others = listeners.filter(({ pid }) => !leasePids.has(pid));
    return LOOPBACKS.filter(
      (host) =>
        lease.some(({ addresses }) => addresses.has(host)) ||
        (lease.some(({ addresses }) => addresses.has("*")) &&
          !others.some(({ addresses }) => addresses.has(host))),
    );
  }

  async function connectOwned(device: Target, devicePort: number): Promise<TcpStream> {
    const udid = udidOf(device);
    const listeners = await listenersOn(devicePort);
    const leasePids = new Set<number>();
    const root = options.sandbox?.rootPid(udid);
    for (const { pid } of listeners) {
      const owned =
        options.sandbox === undefined
          ? await holdsUdid(pid, udid)
          : root !== undefined && (await underRoot([pid], root));
      if (owned) leasePids.add(pid);
    }
    for (const host of dialAddresses(listeners, leasePids)) {
      try {
        return await options.connector.connect(devicePort, CONNECT_TIMEOUT_MS, host);
      } catch {
        // why: the next loopback address may still answer; when none does the holder is told nothing listens.
      }
    }
    throw nothingListens(devicePort);
  }

  async function openListeners(
    devicePort: number,
    grant:
      | { readonly open: () => Promise<void>; readonly release: () => Promise<void> }
      | undefined,
  ): Promise<TcpListener[]> {
    const named = `reverse ${String(devicePort)}`;
    const inUse = new DeviceTcpError(
      "TUNNEL_PORT_IN_USE",
      `${named}: port ${String(devicePort)} is already in use on the worker; pick another port`,
    );
    for (const host of LOOPBACKS) {
      if (await options.probe.isListening(devicePort, undefined, host)) throw inUse;
    }
    await grant?.open();
    const bound: TcpListener[] = [];
    try {
      for (const host of LOOPBACKS) {
        const listener = await options.listeners.listen(devicePort, host);
        if (listener === undefined) throw inUse;
        bound.push(listener);
      }
    } catch (error) {
      await Promise.all(bound.map((listener) => listener.close()));
      // why: a port the grant opened but no listener holds would stay open to the simulator, and a recovery boot would grant it again.
      await grant?.release().catch(() => undefined);
      if (error instanceof DeviceTcpError) throw error;
      throw new DeviceTcpError("TUNNEL_FAILED", `${named}: ${cut(errorMessage(error))}`);
    }
    return bound;
  }

  return {
    // why: the owner check and the connect share one 5 s limit, counted from the caller's `OPEN`; a stream that opens after it is closed.
    async connect(device, devicePort): Promise<TcpStream> {
      let timer: TimerHandle | undefined;
      let timedOut = false;
      const limit = new Promise<never>((_, reject) => {
        timer = options.clock.setTimer(CONNECT_TIMEOUT_MS, () => {
          timedOut = true;
          reject(new DeviceTcpError("TUNNEL_FAILED", "timeout"));
        });
      });
      const opening = connectOwned(device, devicePort);
      void opening.then(
        (stream) => {
          if (timedOut) stream.close();
        },
        () => undefined,
      );
      try {
        return await Promise.race([opening, limit]);
      } finally {
        if (timer !== undefined) options.clock.cancel(timer);
      }
    },
    // why: an app in a simulator tries `::1` before `127.0.0.1`, so the worker listens on the device port itself on both; a port that anything already answers on is refused, because a wildcard holder would leave the bind to succeed on a more specific address nobody dials.
    async reverse(device, devicePort): Promise<DeviceReverse> {
      const sandbox = options.sandbox;
      if (sandbox !== undefined) refuseUnlisted(sandbox, devicePort);
      const udid = sandbox === undefined ? undefined : udidOf(device);
      const grant =
        sandbox === undefined || udid === undefined
          ? undefined
          : {
              open: () => grantOrRefuse(sandbox.grants, udid, devicePort),
              release: () => sandbox.grants.releasePort(udid, devicePort),
            };
      const bound = await openListeners(devicePort, grant);
      // why: a connection that arrives before the tunnel has a handler, or after it is closing, is closed at once.
      let accept: ((stream: TcpStream) => void) | undefined;
      const owned =
        sandbox === undefined || udid === undefined
          ? undefined
          : (stream: TcpStream) => connectionIsOwned(stream.peer, sandbox.rootPid(udid));
      for (const listener of bound) {
        listener.onConnection((stream) => {
          if (owned === undefined) handOn(stream, accept);
          else void owned(stream).then((ok) => handOn(stream, ok ? accept : undefined));
        });
      }
      return {
        close: async () => {
          accept = undefined;
          await Promise.all(bound.map((listener) => listener.close()));
          if (sandbox !== undefined && udid !== undefined) {
            await sandbox.grants.releasePort(udid, devicePort);
          }
        },
        holdsDeviceRule: false,
        hostPort: devicePort,
        onConnection: (handler) => {
          accept = handler;
        },
      };
    },
    supports: (device) => !device.physical,
    sweep: () => Promise.resolve(),
  };
}
