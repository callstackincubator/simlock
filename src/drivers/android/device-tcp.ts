import { type ChunkReader, openDeviceSocket } from "./screen/index.js";
import {
  DeviceTcpError,
  type DeviceReverse,
  type DeviceTcp,
  type SweptDevice,
  unsupportedEmulatorPortMessage,
} from "../../driver-api/io/tcp/index.js";
import { type PhysicalDriverDevice, type VirtualDriverDevice } from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { ProcessResult } from "../../ports/process/index.js";
import type {
  TcpListener,
  TcpListenerFactory,
  TcpStream,
  TcpStreamConnector,
} from "../../ports/tcp/index.js";
import { errorMessage } from "../../shared/error-message/index.js";

// why: the worker keeps these loopback ports for tunnels, so a rule into them is Simlock's own and a sweep may remove it.
const TUNNEL_PORT_FIRST = 47_000;
const TUNNEL_PORT_LAST = 47_999;

const ADB_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 5_000;
const MESSAGE_LIMIT = 200;
const CANNOT_REBIND = "cannot rebind existing socket";

export interface AndroidDeviceTcpOptions {
  // why: the daemon's loopback connector, 127.0.0.1 only; without it the driver reaches no emulator port.
  readonly connector?: TcpStreamConnector | undefined;
  readonly listeners: TcpListenerFactory;
  readonly clock: Clock;
  // why: the driver decides which adb server a device is reached through, and for a phone which check it passes first; a target without a connector cannot open a device port.
  readonly target:
    | ((device: VirtualDriverDevice | PhysicalDriverDevice) => Promise<DeviceSocketTarget>)
    | undefined;
  // why: a sweep acts on a device only once the driver proved it Simlock's own; an emulator on a recorded serial may answer as another's (#284).
  readonly isOwn: (device: VirtualDriverDevice) => Promise<boolean>;
  readonly warn: (message: string, detail: Record<string, unknown>) => void;
  // why: the driver decides which adb server and environment a device's command runs on, and for a phone which check it passes first.
  readonly runAdb: (
    device: VirtualDriverDevice | PhysicalDriverDevice,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ProcessResult>;
}

interface DeviceSocketTarget {
  readonly serial: string;
  connect(timeoutMs: number): Promise<TcpStream>;
}

// why: `openDeviceSocket` read the adb reply through a reader that may already hold the first bytes of the device's answer, so the stream handed on reads through it.
function streamThrough(stream: TcpStream, reader: ChunkReader): TcpStream {
  return {
    close: () => {
      stream.close();
    },
    end: () => {
      stream.end();
    },
    readable: new ReadableStream<Uint8Array>({
      cancel: () => {
        stream.close();
      },
      pull: async (controller) => {
        const chunk = await reader.read();
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
    }),
    write: (bytes) => stream.write(bytes),
  };
}

// why: a worker-side connect that never answers must not hold the caller's connection open, so it ends at 5 s with "timeout", and a refusal reads as the connector's own message.
async function connectWithin(
  options: AndroidDeviceTcpOptions,
  port: number,
  signal: AbortSignal,
): Promise<TcpStream> {
  const connector = options.connector as TcpStreamConnector;
  return await new Promise<TcpStream>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      options.clock.cancel(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const timer = options.clock.setTimer(CONNECT_TIMEOUT_MS, () =>
      finish(() => reject(new DeviceTcpError("TUNNEL_FAILED", "timeout"))),
    );
    const onAbort = (): void =>
      finish(() => reject(new DeviceTcpError("TUNNEL_FAILED", "the tunnel closed")));
    signal.addEventListener("abort", onAbort, { once: true });
    connector.connect(port, CONNECT_TIMEOUT_MS).then(
      (stream) => {
        if (settled) stream.close();
        finish(() => resolve(stream));
      },
      (error: unknown) =>
        finish(() => reject(new DeviceTcpError("TUNNEL_FAILED", cut(errorMessage(error))))),
    );
  });
}

function cut(message: string): string {
  return message.length > MESSAGE_LIMIT ? message.slice(0, MESSAGE_LIMIT) : message;
}

async function listenInRange(
  listeners: TcpListenerFactory,
  skip: ReadonlySet<number>,
): Promise<TcpListener> {
  for (let port = TUNNEL_PORT_FIRST; port <= TUNNEL_PORT_LAST; port += 1) {
    if (skip.has(port)) continue;
    const listener = await listeners.listen(port);
    if (listener !== undefined) return listener;
  }
  throw new DeviceTcpError("TUNNEL_FAILED", "no free tunnel port on the worker");
}

type RunAdb = AndroidDeviceTcpOptions["runAdb"];
type Warn = AndroidDeviceTcpOptions["warn"];
type Target = VirtualDriverDevice | PhysicalDriverDevice;

// why: a rule that cannot be removed is logged and the caller goes on; reclaim and start must not stop for it.
async function attempt(
  run: RunAdb,
  warn: Warn,
  device: Target,
  args: readonly string[],
): Promise<string | undefined> {
  try {
    const result = await run(device, args, ADB_TIMEOUT_MS);
    if (result.code === 0) return result.stdout;
    warn("An adb tunnel cleanup call failed", { args, stderr: cut(result.stderr.trim()) });
  } catch (error) {
    warn("An adb tunnel cleanup call failed", {
      args,
      error: cut(errorMessage(error)),
    });
  }
  return undefined;
}

function fields(output: string): string[][] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 3);
}

// why: at start only a rule into the loopback range the worker keeps for tunnels is Simlock's own; a holder's other rules are not read as such.
async function tunnelRules(
  run: RunAdb,
  warn: Warn,
  device: Target,
): Promise<{ readonly deviceSide: string; readonly port: number }[] | undefined> {
  const listed = await attempt(run, warn, device, ["reverse", "--list"]);
  if (listed === undefined) return undefined;
  const rules: { deviceSide: string; port: number }[] = [];
  for (const [, deviceSide, hostSide] of fields(listed)) {
    const port = Number(/^tcp:(\d{1,5})$/.exec(hostSide ?? "")?.[1]);
    if (deviceSide === undefined || port < TUNNEL_PORT_FIRST || port > TUNNEL_PORT_LAST) continue;
    rules.push({ deviceSide, port });
  }
  return rules;
}

// why: a loopback port the worker still owes a device: a listener whose rule is set or could not be removed, or a rule a leased device kept at start; the device's reclaim frees them.
interface HeldPort {
  readonly port: number;
  readonly listener?: TcpListener | undefined;
}

export interface AndroidDeviceTcp extends DeviceTcp {
  supportsEmulatorPort(device: VirtualDriverDevice | PhysicalDriverDevice): boolean;
  connectEmulatorPort(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    name: string,
    signal: AbortSignal,
  ): Promise<TcpStream>;
  // why: called by the driver's reclaim of a phone and its destroy of a device: an emulator's rules are gone, so every port held for it is free; a phone's rules are only read, and a port some rule on it still points to stays held.
  release(device: VirtualDriverDevice | PhysicalDriverDevice): Promise<void>;
}

export function createAndroidDeviceTcp(options: AndroidDeviceTcpOptions): AndroidDeviceTcp {
  const held = new Map<string, Set<HeldPort>>();
  const keep = (deviceId: string, entry: HeldPort): void => {
    const mine = held.get(deviceId) ?? new Set<HeldPort>();
    mine.add(entry);
    held.set(deviceId, mine);
  };
  // why: a leased emulator or a phone whose rules the sweep could not list; its rules may be live, so `reverse` lists them again before it picks a port (#2360).
  const unlisted = new Map<string, VirtualDriverDevice | PhysicalDriverDevice>();
  // why: an emulator's release while its listing is in flight must outlast the listing: the device is gone, so what the listing read is not held and a failed one is not remembered.
  const releases = new Map<string, number>();
  const holdRules = async (device: VirtualDriverDevice | PhysicalDriverDevice): Promise<void> => {
    const before = releases.get(device.deviceId) ?? 0;
    const rules = await tunnelRules(options.runAdb, options.warn, device);
    if ((releases.get(device.deviceId) ?? 0) !== before) return;
    if (rules === undefined) unlisted.set(device.deviceId, device);
    else unlisted.delete(device.deviceId);
    for (const { port } of rules ?? []) keep(device.deviceId, { port });
  };
  const listAgain = async (): Promise<void> => {
    await Promise.all([...unlisted.values()].map(holdRules));
  };
  const heldPorts = (): Set<number> =>
    new Set([...held.values()].flatMap((mine) => [...mine].map((entry) => entry.port)));
  return {
    supports: () => true,
    supportsEmulatorPort: (device) => !device.physical,
    // why: the emulator program serves adb on its console port + 1, on the worker's own loopback; the connector is the driver's, never a port number from the holder.
    async connectEmulatorPort(device, name, signal): Promise<TcpStream> {
      if (device.physical) {
        throw new DeviceTcpError(
          "TUNNEL_UNSUPPORTED",
          unsupportedEmulatorPortMessage(name, "android", true),
        );
      }
      const consolePort = /^emulator-(\d+)$/.exec(device.address)?.[1];
      if (consolePort === undefined || options.connector === undefined) {
        throw new DeviceTcpError("TUNNEL_FAILED", "the emulator has no adb port yet");
      }
      return await connectWithin(options, Number(consolePort) + 1, signal);
    },
    // why: the host protocol reaches a device port through the target's adb server with no `adb forward` rule, so a worker that dies leaves nothing listening; both answers share one 5 s limit.
    async connect(device, devicePort, signal): Promise<TcpStream> {
      if (options.target === undefined) {
        throw new DeviceTcpError("TUNNEL_FAILED", "this driver has no adb connection to open");
      }
      const target = await options.target(device);
      const limit = new AbortController();
      let timedOut = false;
      const timer = options.clock.setTimer(CONNECT_TIMEOUT_MS, () => {
        timedOut = true;
        limit.abort();
      });
      const relay = () => limit.abort();
      signal.addEventListener("abort", relay, { once: true });
      try {
        const outcome = await openDeviceSocket({
          connect: (timeoutMs) => target.connect(timeoutMs),
          serial: target.serial,
          service: `tcp:${String(devicePort)}`,
          signal: limit.signal,
          timeoutMs: CONNECT_TIMEOUT_MS,
        });
        if (timedOut) {
          if (outcome.kind === "open") outcome.stream.close();
          throw new DeviceTcpError("TUNNEL_FAILED", "timeout");
        }
        if (outcome.kind === "open") return streamThrough(outcome.stream, outcome.reader);
        throw new DeviceTcpError(
          "TUNNEL_FAILED",
          cut(
            outcome.kind === "refused"
              ? outcome.reason
              : `adb cannot reach ${target.serial}: ${outcome.reason}`,
          ),
        );
      } catch (error) {
        if (timedOut && !(error instanceof DeviceTcpError)) {
          throw new DeviceTcpError("TUNNEL_FAILED", "timeout");
        }
        throw error;
      } finally {
        options.clock.cancel(timer);
        signal.removeEventListener("abort", relay);
      }
    },
    async release(device): Promise<void> {
      if (!device.physical) {
        unlisted.delete(device.deviceId);
        releases.set(device.deviceId, (releases.get(device.deviceId) ?? 0) + 1);
      }
      const mine = held.get(device.deviceId);
      if (mine === undefined) return;
      // why: Simlock removes no rule it did not set on a phone, so a port a rule there still points to stays reserved; a phone whose rules cannot be read keeps all its ports.
      const rules = device.physical ? await tunnelRules(options.runAdb, options.warn, device) : [];
      const pointed = new Set(rules?.map(({ port }) => port) ?? [...mine].map(({ port }) => port));
      const freed = [...mine].filter((entry) => !pointed.has(entry.port));
      for (const entry of freed) mine.delete(entry);
      if (mine.size === 0) held.delete(device.deviceId);
      await Promise.all(freed.map((entry) => entry.listener?.close()));
    },
    async sweep(devices: readonly SweptDevice[]): Promise<void> {
      await Promise.all(
        devices.map(async ({ device, leased }) => {
          // why: a phone is a person's device whose other rules Simlock cannot tell from its own, so the sweep only reads its rules and keeps the ports they point to from the next `reverse`.
          if (device.physical) return await holdRules(device);
          if (!(await options.isOwn(device))) return;
          if (leased) return await holdRules(device);
          for (const { deviceSide } of (await tunnelRules(options.runAdb, options.warn, device)) ??
            []) {
            await attempt(options.runAdb, options.warn, device, [
              "reverse",
              "--remove",
              deviceSide,
            ]);
          }
        }),
      );
    },
    async reverse(device, devicePort): Promise<DeviceReverse> {
      await listAgain();
      const listener = await listenInRange(options.listeners, heldPorts());
      const refuse = async (error: DeviceTcpError): Promise<never> => {
        await listener.close();
        throw error;
      };
      const named = `reverse ${String(devicePort)}`;
      let result: ProcessResult;
      try {
        result = await options.runAdb(
          device,
          ["reverse", "--no-rebind", `tcp:${String(devicePort)}`, `tcp:${String(listener.port)}`],
          ADB_TIMEOUT_MS,
        );
      } catch (error) {
        return await refuse(
          new DeviceTcpError("TUNNEL_FAILED", `${named}: ${cut(errorMessage(error))}`),
        );
      }
      if (result.code !== 0) {
        const message = result.stderr.trim();
        return await refuse(
          message.includes(CANNOT_REBIND)
            ? new DeviceTcpError(
                "TUNNEL_PORT_IN_USE",
                `${named}: the device port is already reversed; remove that rule first`,
              )
            : new DeviceTcpError("TUNNEL_FAILED", `${named}: ${cut(message)}`),
        );
      }
      const mine: HeldPort = { listener, port: listener.port };
      keep(device.deviceId, mine);
      // why: once the rule is being removed, or when its removal fails, a connection that still arrives is closed at once.
      let accept: ((stream: TcpStream) => void) | undefined;
      listener.onConnection((stream) => {
        if (accept === undefined) stream.close();
        else accept(stream);
      });
      return {
        close: async () => {
          accept = undefined;
          let failure: Error | undefined;
          try {
            const removed = await options.runAdb(
              device,
              ["reverse", "--remove", `tcp:${String(devicePort)}`],
              ADB_TIMEOUT_MS,
            );
            if (removed.code !== 0) failure = new Error(cut(removed.stderr.trim()));
          } catch (error) {
            failure = new Error(cut(errorMessage(error)));
          }
          // why: a rule that is still set points at this port, so the listener stays reserved until the device's reclaim removes the rule.
          if (failure !== undefined) throw failure;
          held.get(device.deviceId)?.delete(mine);
          await listener.close();
        },
        hostPort: listener.port,
        onConnection: (handler) => {
          accept = handler;
        },
      };
    },
  };
}
