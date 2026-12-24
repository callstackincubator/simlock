import { describe, expect, it } from "vitest";

import { DeviceTcpError } from "../../../../driver-api/io/tcp/index.js";
import { type VirtualDriverDevice } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import {
  FakeTcpPeer,
  FakeTcpListenerFactory,
  FakeTcpProbe,
  FakeTcpStreamConnector,
  type LoopbackHost,
  type TcpStream,
} from "../../../../ports/tcp/index.js";
import {
  type ProcessResult,
  ProcessSpawnError,
  type ProcessRunner,
} from "../../../../ports/process/index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { createIosDeviceTcp } from "./device-tcp.js";
import { JailGrants } from "./jail-grants.js";

const UDID = "5A1E4B7C-0000-4000-8000-00000000AAAA";
const OTHER_UDID = "5A1E4B7C-0000-4000-8000-00000000BBBB";
const PORT = 9100;
const JAIL_DIRECTORY = "/pkg/dist/jail";
const JAIL_FOLDER = `/home/.simlock/jail/${UDID}`;
const ROOT_PID = 500;

const simulator: VirtualDriverDevice = {
  address: UDID,
  deviceId: "dev_1",
  driverData: { deviceTypeId: "iphone", name: "simlock-1", runtimeId: "ios", udid: UDID },
  physical: false,
};

// why: the lines `lsof -nP -iTCP:<p> -sTCP:LISTEN -Fpn` printed on this Mac for a process on two loopback addresses and one on all interfaces.
function lsofOutput(...holders: readonly (readonly [number, ...string[]])[]): string {
  return holders
    .map(([pid, ...addresses]) =>
      [
        `p${String(pid)}`,
        ...addresses.flatMap((address, index) => [
          `f${String(5 + index)}`,
          `n${address}:${String(PORT)}`,
        ]),
      ].join("\n"),
    )
    .join("\n")
    .concat("\n");
}

const ok = (stdout: string): ProcessResult => ({ code: 0, stderr: "", stdout });

// why: stands in for `lsof` and `ps eww` by what they were asked, not by the order of the calls.
class MachineRunner implements ProcessRunner {
  lookup: ProcessResult | Error | "hangs" = { code: 1, stderr: "", stdout: "" };
  readonly environments = new Map<number, string>();
  readonly issued: (readonly string[])[] = [];
  issue: ProcessResult = { code: 0, stderr: "", stdout: "TOKEN1\n" };
  // why: `lsof -nP -a -iTCP:<port> -Fpn`, which names the sockets of one connection, and `ps -axo pid=,ppid=`, which names every process's parent.
  peerLookup: ProcessResult | Error = { code: 1, stderr: "", stdout: "" };
  readonly parents = new Map<number, number>();
  parentTable: ProcessResult | undefined;

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    if (command === `${JAIL_DIRECTORY}/simlock-jail`) {
      this.issued.push(args);
      return this.issue;
    }
    if (command === "lsof") return await this.#lsof(args);
    if (args[0] === "-axo") {
      if (this.parentTable !== undefined) return this.parentTable;
      const lines = [...this.parents].map(([pid, ppid]) => `${String(pid)} ${String(ppid)}`);
      return ok(`${lines.join("\n")}\n`);
    }
    const pid = Number(args.at(-1));
    const environment = this.environments.get(pid);
    return environment === undefined
      ? { code: 1, stderr: "", stdout: "" }
      : ok(`PID TT STAT TIME COMMAND\n${String(pid)} ?? S 0:00.01 ${environment}\n`);
  }

  async #lsof(args: readonly string[]): Promise<ProcessResult> {
    if (args.includes("-a")) {
      if (this.peerLookup instanceof Error) throw this.peerLookup;
      return this.peerLookup;
    }
    if (this.lookup === "hangs") return await new Promise<ProcessResult>(() => undefined);
    if (this.lookup instanceof Error) throw this.lookup;
    return this.lookup;
  }

  spawn(): never {
    throw new Error("unused");
  }

  spawnStreaming(): never {
    throw new Error("unused");
  }
}

class FailingOnIpv6Listeners extends FakeTcpListenerFactory {
  override listen(port: number, host: LoopbackHost = "127.0.0.1") {
    if (host === "::1") return Promise.reject(new Error("listen EACCES"));
    return super.listen(port, host);
  }
}

// why: a connect a test settles itself, so it can resolve after the caller's 5 s limit.
class DeferredConnector extends FakeTcpStreamConnector {
  readonly settle: { open?: () => void } = {};
  readonly peer = new FakeTcpPeer();

  override connect(): Promise<TcpStream> {
    return new Promise<TcpStream>((resolve) => {
      this.settle.open = () => resolve(this.peer.stream);
    });
  }
}

class HangingConnector extends FakeTcpStreamConnector {
  override connect(): Promise<TcpStream> {
    return new Promise<TcpStream>(() => undefined);
  }
}

function setup(
  connector: FakeTcpStreamConnector = new FakeTcpStreamConnector(),
  listeners: FakeTcpListenerFactory = new FakeTcpListenerFactory(),
  probe: FakeTcpProbe = new FakeTcpProbe(),
  sandboxPorts?: readonly number[],
) {
  const runner = new MachineRunner();
  const clock = new FakeClock();
  const filesystem = new MemoryFilesystem();
  const root: { pid: number | undefined } = { pid: ROOT_PID };
  const sandbox =
    sandboxPorts === undefined
      ? undefined
      : {
          grants: new JailGrants({
            clock,
            filesystem,
            jailDirectory: JAIL_DIRECTORY,
            jailRoot: "/home/.simlock/jail",
            processRunner: runner,
            rootPid: () => root.pid,
          }),
          reversePorts: sandboxPorts,
          rootPid: () => root.pid,
        };
  const deviceTcp = createIosDeviceTcp({
    clock,
    connector,
    listeners,
    probe,
    runner,
    ...(sandbox === undefined ? {} : { sandbox }),
  });
  const signal = new AbortController().signal;
  const connect = () => deviceTcp.connect(simulator, PORT, signal);
  const dialled = (): readonly LoopbackHost[] => connector.connections.map(({ host }) => host);
  const reverse = () => deviceTcp.reverse(simulator, PORT, signal);
  return { clock, connect, deviceTcp, connector, dialled, filesystem, reverse, root, runner };
}

const environmentOf = (udid: string) =>
  `/bin/app PATH=/usr/bin SIMULATOR_UDID=${udid} HOME=/Users/x`;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const NOTHING = `nothing on the lease's simulator listens on port ${String(PORT)}`;

async function reachesOwnedListeners(): Promise<void> {
  const accepted: {
    readonly name: string;
    readonly holders: readonly (readonly [number, ...string[]])[];
    readonly environments: Record<number, string>;
    readonly dialled: readonly LoopbackHost[];
  }[] = [
    {
      dialled: ["127.0.0.1"],
      environments: { 10: environmentOf(UDID) },
      holders: [[10, "127.0.0.1", "[::1]"]],
      name: "the lease's simulator on 127.0.0.1",
    },
    {
      dialled: ["::1"],
      environments: { 10: environmentOf(UDID) },
      holders: [[10, "[::1]"]],
      name: "the lease's simulator on ::1 only",
    },
    {
      dialled: ["127.0.0.1"],
      environments: { 10: environmentOf(UDID) },
      holders: [[10, "*"]],
      name: "the lease's simulator on all interfaces",
    },
    {
      dialled: ["::1"],
      environments: { 10: environmentOf(UDID), 20: environmentOf(OTHER_UDID) },
      holders: [
        [10, "*"],
        [20, "127.0.0.1"],
      ],
      name: "all interfaces while another process holds 127.0.0.1",
    },
    {
      dialled: ["::1"],
      environments: { 10: environmentOf(UDID), 20: environmentOf(OTHER_UDID) },
      holders: [
        [10, "[::1]"],
        [20, "127.0.0.1"],
      ],
      name: "::1 while another simulator holds 127.0.0.1",
    },
  ];
  for (const { dialled, environments, holders, name } of accepted) {
    const machine = setup();
    machine.runner.lookup = ok(lsofOutput(...holders));
    for (const [pid, environment] of Object.entries(environments)) {
      machine.runner.environments.set(Number(pid), environment);
    }
    const stream = await machine.connect();
    expect(machine.dialled(), name).toEqual(dialled);

    const peer = machine.connector.connections[0]?.peer;
    await stream.write("ping");
    expect(peer?.writtenText(), name).toBe("ping");
    peer?.send("pong");
    const reader = stream.readable.getReader();
    expect(new TextDecoder().decode((await reader.read()).value), name).toBe("pong");
  }
}

async function refusesForeignListeners(): Promise<void> {
  const refused: {
    readonly name: string;
    readonly lookup: ProcessResult | Error;
    readonly environments: Record<number, string>;
    readonly message: string;
  }[] = [
    {
      environments: { 20: environmentOf(OTHER_UDID) },
      lookup: ok(lsofOutput([20, "127.0.0.1"])),
      message: NOTHING,
      name: "another simulator's process",
    },
    {
      environments: { 30: "/usr/bin/adb PATH=/usr/bin HOME=/Users/x" },
      lookup: ok(lsofOutput([30, "*"])),
      message: NOTHING,
      name: "a worker process with no SIMULATOR_UDID",
    },
    {
      environments: { 30: `/usr/bin/node server.js --env=SIMULATOR_UDID=${UDID} PATH=/usr/bin` },
      lookup: ok(lsofOutput([30, "127.0.0.1"])),
      message: NOTHING,
      name: "SIMULATOR_UDID only inside an argument",
    },
    {
      environments: {},
      lookup: { code: 1, stderr: "", stdout: "" },
      message: NOTHING,
      name: "lookup exit 1 with no output",
    },
    {
      environments: {},
      lookup: { code: 2, stderr: "lsof: can't run\nsecond line", stdout: "" },
      message: "could not check the port's owner: lsof: can't run",
      name: "lookup exit 2",
    },
    {
      environments: {},
      lookup: new ProcessSpawnError("lsof", ["-nP"]),
      message: "could not check the port's owner: Failed to spawn lsof -nP",
      name: "lookup that cannot start",
    },
  ];
  for (const { environments, lookup, message, name } of refused) {
    const machine = setup();
    machine.runner.lookup = lookup;
    for (const [pid, environment] of Object.entries(environments)) {
      machine.runner.environments.set(Number(pid), environment);
    }
    await expect(machine.connect(), name).rejects.toMatchObject({ message });
    expect(machine.connector.connections, name).toEqual([]);
  }
}

async function timesOutAHangingStep(): Promise<void> {
  for (const hanging of ["lookup", "connect"] as const) {
    const machine = setup(hanging === "connect" ? new HangingConnector() : undefined);
    machine.runner.lookup = hanging === "lookup" ? "hangs" : ok(lsofOutput([10, "127.0.0.1"]));
    machine.runner.environments.set(10, environmentOf(UDID));
    const connecting = machine.connect();
    const outcome = promiseState(connecting);
    await settle();
    machine.clock.advance(4_999);
    await settle();
    expect(outcome.state, `${hanging} at 4.9 s`).toBe("pending");
    machine.clock.advance(1);
    await settle();
    expect(outcome.state, `${hanging} at 5 s`).toBe("rejected");
    await expect(connecting).rejects.toMatchObject({ message: "timeout" });
  }
}

async function closesALateConnect(): Promise<void> {
  const late = new DeferredConnector();
  const slow = setup(late);
  slow.runner.lookup = ok(lsofOutput([10, "127.0.0.1"]));
  slow.runner.environments.set(10, environmentOf(UDID));
  const slowOutcome = promiseState(slow.connect());
  await settle();
  slow.clock.advance(5_000);
  await settle();
  expect(slowOutcome.state, "5 s with the connect pending").toBe("rejected");
  expect(late.peer.closed, "stream still open before the connect resolves").toBe(false);
  late.settle.open?.();
  await settle();
  expect(late.peer.closed, "a stream that opens after the reset is closed").toBe(true);
}

async function refusesAfterTheOwnerMoved(): Promise<void> {
  const moved = setup();
  moved.runner.lookup = ok(lsofOutput([10, "127.0.0.1"]));
  moved.runner.environments.set(10, environmentOf(UDID));
  await moved.connect();
  moved.runner.environments.set(10, environmentOf(OTHER_UDID));
  await expect(moved.connect()).rejects.toMatchObject({ message: NOTHING });
}

// why: the owner check is pure decision logic with many cases over the real lsof lines, which the module's one surface (the tunnel module) cannot enumerate cheaply; the spec names this seam.
describe("iOS deviceTcp forward connections", () => {
  it("reaches the port only when a process of the lease's simulator listens there", async () => {
    await reachesOwnedListeners();
    await refusesForeignListeners();
    await timesOutAHangingStep();
    await closesALateConnect();
    await refusesAfterTheOwnerMoved();
  });
});

describe("iOS deviceTcp reverse", () => {
  it("listens on exactly the device port on both loopbacks and refuses a port anything listens on", async () => {
    const listeners = new FakeTcpListenerFactory();
    const free = setup(undefined, listeners);
    const reverse = await free.reverse();
    expect(reverse.hostPort).toBe(PORT);
    expect(reverse.holdsDeviceRule).toBe(false);
    expect(listeners.listeners.map(({ address, port }) => [address, port])).toEqual([
      ["127.0.0.1", PORT],
      ["::1", PORT],
    ]);
    const arrived: TcpStream[] = [];
    reverse.onConnection((stream) => arrived.push(stream));
    for (const listener of listeners.listeners) listener.connect();
    expect(arrived).toHaveLength(2);

    await reverse.close();
    expect(listeners.listeners.map(({ closed }) => closed)).toEqual([true, true]);

    const refused: {
      readonly name: string;
      readonly prepare: (taken: { listeners: FakeTcpListenerFactory; probe: FakeTcpProbe }) => void;
    }[] = [
      {
        name: "127.0.0.1 taken at bind",
        prepare: (t) => t.listeners.busyOn.add(`127.0.0.1:${String(PORT)}`),
      },
      { name: "::1 taken at bind", prepare: (t) => t.listeners.busyOn.add(`::1:${String(PORT)}`) },
      { name: "127.0.0.1 answers", prepare: (t) => t.probe.startListening(PORT) },
      { name: "::1 answers", prepare: (t) => t.probe.startListening(PORT, "::1") },
      {
        name: "[::] answers on both",
        prepare: (t) => {
          t.probe.startListening(PORT);
          t.probe.startListening(PORT, "::1");
        },
      },
    ];
    for (const { name, prepare } of refused) {
      const taken = { listeners: new FakeTcpListenerFactory(), probe: new FakeTcpProbe() };
      prepare(taken);
      const machine = setup(undefined, taken.listeners, taken.probe);
      await expect(machine.reverse(), name).rejects.toMatchObject({
        code: "TUNNEL_PORT_IN_USE",
        message: `reverse ${String(PORT)}: port ${String(PORT)} is already in use on the worker; pick another port`,
      });
      expect(
        taken.listeners.listeners.filter(({ closed }) => !closed),
        name,
      ).toEqual([]);
    }

    const failing = new FailingOnIpv6Listeners();
    await expect(setup(undefined, failing).reverse()).rejects.toMatchObject({
      code: "TUNNEL_FAILED",
      message: `reverse ${String(PORT)}: listen EACCES`,
    });
    expect(failing.listeners.map(({ closed }) => closed)).toEqual([true]);
  });
});

const GRANT_CLASS = `com.simlock.loopback.${UDID}.${String(PORT)}`;

// why: the jail library in the simulator, which reads the grants file and writes the number of the last line it applied to `ack`.
async function acknowledge(filesystem: MemoryFilesystem): Promise<void> {
  const lines = (await filesystem.readFile(`${JAIL_FOLDER}/grants`)).split("\n").filter(Boolean);
  await filesystem.writeFileAtomic(`${JAIL_FOLDER}/ack`, `${String(lines.length)}\n`);
}

async function grantsOf(filesystem: MemoryFilesystem): Promise<string> {
  return await filesystem.readFile(`${JAIL_FOLDER}/grants`).catch(() => "");
}

// why: steps the fake clock one poll at a time until the grant line is appended, as the library would see it.
async function untilGranted(
  clock: FakeClock,
  filesystem: MemoryFilesystem,
  lines: number,
): Promise<void> {
  for (let step = 0; step < 40; step++) {
    if ((await grantsOf(filesystem)).split("\n").filter(Boolean).length >= lines) return;
    await settle();
    clock.advance(100);
  }
}

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")("iOS deviceTcp sandboxed reverse", () => {
  it("opens a listed port after the jail acknowledges its grant, and releases it on close", async () => {
    const listeners = new FakeTcpListenerFactory();
    const { clock, filesystem, reverse, runner } = setup(
      new FakeTcpStreamConnector(),
      listeners,
      new FakeTcpProbe(),
      [PORT, 9200],
    );
    await filesystem.mkdirp(JAIL_FOLDER);
    await filesystem.writeFileAtomic(`${JAIL_FOLDER}/grants`, "");

    const started = clock.now();
    const opening = reverse();
    await untilGranted(clock, filesystem, 1);
    expect(runner.issued).toEqual([["issue", "generic", GRANT_CLASS, String(ROOT_PID)]]);
    expect(await grantsOf(filesystem)).toBe(`1 grant ${GRANT_CLASS} TOKEN1\n`);
    expect(listeners.listeners).toEqual([]);

    while (clock.now() < started + 1_900) {
      await settle();
      clock.advance(100);
    }
    expect(listeners.listeners).toEqual([]);
    await acknowledge(filesystem);
    clock.advance(100);
    const tunnel = await opening;
    expect(listeners.listeners.map(({ address, port }) => `${address}:${String(port)}`)).toEqual([
      `127.0.0.1:${String(PORT)}`,
      `::1:${String(PORT)}`,
    ]);

    const closing = tunnel.close();
    await untilGranted(clock, filesystem, 2);
    await closing;
    expect(await grantsOf(filesystem)).toBe(
      `1 grant ${GRANT_CLASS} TOKEN1\n2 release ${GRANT_CLASS}\n`,
    );
  });

  it("refuses a port the sandbox cannot open with its code, and leaves nothing listening", async () => {
    const message = (list: string) =>
      `reverse ${String(PORT)}: this worker's sandbox opens only the ports in ios.sandbox.reversePorts (${list})`;
    const late = `reverse ${String(PORT)}: the sandbox did not open the port within 2 s`;
    const released = `1 grant ${GRANT_CLASS} TOKEN1\n2 release ${GRANT_CLASS}\n`;
    const cases: {
      readonly name: string;
      readonly ports: readonly number[];
      readonly arrange?: (
        world: ReturnType<typeof setup>,
        probe: FakeTcpProbe,
        listeners: FakeTcpListenerFactory,
      ) => Promise<void>;
      readonly code: string;
      readonly text: string;
      readonly grants: string;
      readonly waitsTwoSeconds?: true;
    }[] = [
      {
        code: "TUNNEL_PORT_NOT_ALLOWED",
        grants: "",
        name: "an unlisted port",
        ports: [9200, 9300],
        text: message("9200, 9300"),
      },
      {
        code: "TUNNEL_PORT_NOT_ALLOWED",
        grants: "",
        name: "an empty list",
        ports: [],
        text: message(""),
      },
      {
        code: "TUNNEL_FAILED",
        grants: released,
        name: "an acknowledgement that never comes",
        ports: [PORT],
        text: late,
        waitsTwoSeconds: true,
      },
      {
        arrange: async ({ filesystem }) => {
          await filesystem.writeFileAtomic(`${JAIL_FOLDER}/ack`, "0\n");
        },
        code: "TUNNEL_FAILED",
        grants: released,
        name: "an acknowledgement of an older line",
        ports: [PORT],
        text: late,
      },
      {
        arrange: async ({ filesystem }) => {
          await filesystem.writeFileAtomic(`${JAIL_FOLDER}/elsewhere`, "1\n");
          filesystem.defineSymlink(`${JAIL_FOLDER}/ack`, `${JAIL_FOLDER}/elsewhere`);
        },
        code: "TUNNEL_FAILED",
        grants: released,
        name: "an acknowledgement file that is a link",
        ports: [PORT],
        text: late,
      },
      {
        arrange: async ({ runner }) => {
          runner.issue = { code: 70, stderr: "simlock-jail: cannot issue x: 1\n", stdout: "" };
        },
        code: "TUNNEL_FAILED",
        grants: "",
        name: "a token the jail cannot issue",
        ports: [PORT],
        text: `reverse ${String(PORT)}: the sandbox could not issue the grant: simlock-jail: cannot issue x: 1`,
      },
      {
        arrange: async (_world, probe) => {
          probe.startListening(PORT);
        },
        code: "TUNNEL_PORT_IN_USE",
        grants: "",
        name: "a listed port something already listens on",
        ports: [PORT],
        text: `reverse ${String(PORT)}: port ${String(PORT)} is already in use on the worker; pick another port`,
      },
      {
        arrange: async ({ filesystem }, _probe, listeners) => {
          await filesystem.writeFileAtomic(`${JAIL_FOLDER}/ack`, "1\n");
          listeners.busy.add(PORT);
        },
        code: "TUNNEL_PORT_IN_USE",
        grants: released,
        name: "a listed port another process binds after the grant",
        ports: [PORT],
        text: `reverse ${String(PORT)}: port ${String(PORT)} is already in use on the worker; pick another port`,
      },
    ];
    for (const row of cases) {
      const listeners = new FakeTcpListenerFactory();
      const probe = new FakeTcpProbe();
      const world = setup(new FakeTcpStreamConnector(), listeners, probe, row.ports);
      await world.filesystem.mkdirp(JAIL_FOLDER);
      await world.filesystem.writeFileAtomic(`${JAIL_FOLDER}/grants`, "");
      await row.arrange?.(world, probe, listeners);
      const started = world.clock.now();
      const refused = world.reverse().then(
        () => undefined,
        (error: unknown) => error,
      );
      await advanceUntil(world.clock, refused, { withinMs: 4_000, stepMs: 100 });
      if (row.waitsTwoSeconds === true) {
        expect(world.clock.now() - started, row.name).toBeGreaterThanOrEqual(2_000);
        expect(world.clock.now() - started, row.name).toBeLessThanOrEqual(2_200);
      }
      const error = await refused;
      expect(error, row.name).toBeInstanceOf(DeviceTcpError);
      expect(
        { code: (error as DeviceTcpError).code, text: (error as Error).message },
        row.name,
      ).toEqual({
        code: row.code,
        text: row.text,
      });
      expect(await grantsOf(world.filesystem), row.name).toBe(row.grants);
      expect(listeners.listeners, row.name).toEqual([]);
    }
  });

  it("keeps a port open to the simulator while one tunnel holds it, whichever other tunnel of that port is refused by its listen, times out waiting for the jail, or closes while another waits", async () => {
    const listeners = new FakeTcpListenerFactory();
    const world = setup(new FakeTcpStreamConnector(), listeners, new FakeTcpProbe(), [PORT]);
    const first = await openSandboxedTunnel(world);
    const attempt = () =>
      world.reverse().then(
        () => undefined,
        (error: unknown) => error,
      );

    listeners.busy.add(PORT);
    const refused = attempt();
    await untilGranted(world.clock, world.filesystem, 2);
    await acknowledge(world.filesystem);
    world.clock.advance(100);
    expect(await refused).toMatchObject({ code: "TUNNEL_PORT_IN_USE" });

    const unacknowledged = attempt();
    await untilGranted(world.clock, world.filesystem, 3);
    await advanceUntil(world.clock, unacknowledged, { withinMs: 4_000, stepMs: 100 });
    expect(await unacknowledged).toMatchObject({ code: "TUNNEL_FAILED" });
    const grants = `1 grant ${GRANT_CLASS} TOKEN1\n2 grant ${GRANT_CLASS} TOKEN1\n3 grant ${GRANT_CLASS} TOKEN1\n`;
    expect(await grantsOf(world.filesystem)).toBe(grants);

    listeners.busy.delete(PORT);
    const waiting = world.reverse();
    await untilGranted(world.clock, world.filesystem, 4);
    const closing = first.close();
    await closing;
    expect(await grantsOf(world.filesystem)).toBe(`${grants}4 grant ${GRANT_CLASS} TOKEN1\n`);
    await acknowledge(world.filesystem);
    world.clock.advance(100);
    const last = await waiting;

    await last.close();
    expect(await grantsOf(world.filesystem)).toBe(
      `${grants}4 grant ${GRANT_CLASS} TOKEN1\n5 release ${GRANT_CLASS}\n`,
    );
  });

  it("appends no grant on a worker without the sandbox", async () => {
    const { filesystem, reverse, runner } = setup();
    await reverse();
    expect(runner.issued).toEqual([]);
    expect(await grantsOf(filesystem)).toBe("");
  });
});

async function openSandboxedTunnel(world: ReturnType<typeof setup>) {
  await world.filesystem.mkdirp(JAIL_FOLDER);
  await world.filesystem.writeFileAtomic(`${JAIL_FOLDER}/grants`, "");
  const opening = world.reverse();
  await untilGranted(world.clock, world.filesystem, 1);
  await acknowledge(world.filesystem);
  world.clock.advance(100);
  return await opening;
}

// why: what `lsof -nP -a -iTCP:<port> -Fpn` printed for one connection: the client's socket and the worker's own end of it.
function connectionOf(clientPid: number, address: string, port: number): ProcessResult {
  const shown = address === "::1" ? "[::1]" : address;
  return ok(
    [
      `p${String(clientPid)}`,
      "f9",
      `n${shown}:${String(port)}->${shown}:${String(PORT)}`,
      "p999",
      "f12",
      `n${shown}:${String(PORT)}->${shown}:${String(port)}`,
      "",
    ].join("\n"),
  );
}

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")("iOS deviceTcp sandboxed connections", () => {
  it("hands a reverse connection on only from a process under the lease's root launchd_sim", async () => {
    const simulatorTree: [number, number][] = [
      [ROOT_PID, 1],
      [501, ROOT_PID],
      [700, 501],
      [600, 1],
      [800, 600],
      [900, 1],
      [999, 1],
    ];
    const cases: {
      readonly name: string;
      readonly handed: boolean;
      readonly address?: "127.0.0.1" | "::1";
      readonly peer?: boolean;
      readonly lookup?: ProcessResult | Error;
      readonly client?: number;
      readonly parentTable?: ProcessResult;
      readonly rootKnown?: false;
    }[] = [
      { client: 700, handed: true, name: "an app of the lease" },
      { address: "::1", client: 700, handed: true, name: "an app of the lease on ::1" },
      {
        client: 800,
        handed: false,
        name: "an app of another simulator, or under a decoy launchd_sim naming the lease's folder",
      },
      { client: 900, handed: false, name: "a worker process" },
      {
        handed: false,
        lookup: { code: 1, stderr: "", stdout: "" },
        name: "a peer that exited before lsof",
      },
      {
        handed: false,
        lookup: {
          ...connectionOf(700, "127.0.0.1", 50_001),
          code: 2,
          stderr: "lsof: failed\n",
        },
        name: "an lsof that fails",
      },
      { handed: false, lookup: new Error("lsof: not found"), name: "an lsof that cannot run" },
      {
        handed: false,
        lookup: ok("p999\nf12\nn127.0.0.1:9100->127.0.0.1:50001\n"),
        name: "an lsof that shows only the worker's own end",
      },
      {
        client: 700,
        handed: false,
        name: "a ps that fails",
        parentTable: { code: 1, stderr: "ps: failed\n", stdout: "700 501\n501 500\n500 1\n" },
      },
      {
        client: 700,
        handed: false,
        name: "a root launchd_sim that is not known",
        rootKnown: false,
      },
      { client: 700, handed: false, name: "a connection that names no peer", peer: false },
    ];
    for (const row of cases) {
      const listeners = new FakeTcpListenerFactory();
      const world = setup(new FakeTcpStreamConnector(), listeners, new FakeTcpProbe(), [PORT]);
      world.runner.environments.set(900, environmentOf(UDID));
      for (const [pid, ppid] of simulatorTree) world.runner.parents.set(pid, ppid);
      const address = row.address ?? "127.0.0.1";
      world.runner.peerLookup = row.lookup ?? connectionOf(row.client ?? 0, address, 50_001);
      world.runner.parentTable = row.parentTable;
      const tunnel = await openSandboxedTunnel(world);
      if (row.rootKnown === false) world.root.pid = undefined;
      const arrived: TcpStream[] = [];
      tunnel.onConnection((stream) => arrived.push(stream));
      const listener = listeners.listeners.find((candidate) => candidate.address === address);
      const peer = listener?.connect(row.peer === false ? undefined : { address, port: 50_001 });
      await settle();
      expect({ closed: peer?.closed, handed: arrived.length === 1 }, row.name).toEqual({
        closed: !row.handed,
        handed: row.handed,
      });
    }
  });
});

describe("iOS deviceTcp sandboxed forward connections", () => {
  it("connects a forward tunnel only to a listener under the lease's root launchd_sim", async () => {
    const cases: {
      readonly name: string;
      readonly pid: number;
      readonly reaches: boolean;
      readonly rootKnown?: false;
    }[] = [
      { name: "an app of the lease", pid: 700, reaches: true },
      { name: "an app of the lease, root unknown", pid: 700, reaches: false, rootKnown: false },
      { name: "an app of another simulator that names the lease's udid", pid: 800, reaches: false },
      { name: "a worker process that names the lease's udid", pid: 900, reaches: false },
    ];
    for (const row of cases) {
      const world = setup(undefined, undefined, undefined, [PORT]);
      for (const [pid, ppid] of [
        [ROOT_PID, 1],
        [501, ROOT_PID],
        [700, 501],
        [600, 1],
        [800, 600],
        [900, 1],
      ] as const) {
        world.runner.parents.set(pid, ppid);
      }
      if (row.rootKnown === false) world.root.pid = undefined;
      world.runner.lookup = ok(lsofOutput([row.pid, "127.0.0.1"]));
      world.runner.environments.set(row.pid, environmentOf(UDID));
      const reached = world.connect().then(
        () => "connected",
        (error: unknown) => (error as Error).message,
      );
      await settle();
      expect(await reached, row.name).toBe(row.reaches ? "connected" : NOTHING);
      expect(world.dialled(), row.name).toEqual(row.reaches ? ["127.0.0.1"] : []);
    }
  });
});

describe("iOS deviceTcp supports", () => {
  it("takes tunnels for a simulator lease and none for an iPhone lease", () => {
    const { deviceTcp } = setup();
    const iPhone = { ...simulator, enrolledApps: [], physical: true } as const;
    expect(deviceTcp.supports(simulator)).toBe(true);
    expect(deviceTcp.supports(iPhone)).toBe(false);
  });
});
