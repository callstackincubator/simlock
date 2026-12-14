import { FakeTcpPeer, type TcpStream } from "../../../ports/tcp/index.js";
import {
  DeviceTcpError,
  type DeviceReverse,
  type DeviceTcp,
  type SweptDevice,
} from "./device-tcp.js";

class FakeReverse implements DeviceReverse {
  closed = false;
  readonly #listeners: ((stream: TcpStream) => void)[] = [];

  constructor(
    readonly hostPort: number,
    private readonly onClose: () => void,
    private readonly failure: () => Error | undefined,
    private readonly gate: () => Promise<void> | undefined,
    readonly holdsDeviceRule: boolean,
  ) {}

  onConnection(listener: (stream: TcpStream) => void): void {
    this.#listeners.push(listener);
  }

  async close(): Promise<void> {
    await this.gate();
    const failure = this.failure();
    if (failure !== undefined) throw failure;
    this.closed = true;
    this.onClose();
  }

  accept(stream: TcpStream): void {
    for (const listener of this.#listeners) listener(stream);
  }
}

// why: a driver's `deviceTcp` member for tests: `reversed` holds the device ports whose rule is set,
// `openFromDevice` plays the device opening a connection to one of them, and `listening` holds the
// device ports a `connect` from the worker reaches, each answered by a peer in `connections`.
export class FakeDeviceTcp implements DeviceTcp {
  // why: a test sets this to make every rule removal fail, as an adb that does not answer does.
  closeFailure: Error | undefined;
  // why: a test sets a device port's failure to make its `reverse` refuse, as adb does for a port already reversed.
  readonly failures = new Map<number, Error>();
  // why: every device port a `reverse` ever set, in order, so a test can tell a rule that arrived late from one that never came.
  readonly reverseLog: number[] = [];
  // why: a test sets this to hold every `reverse` until it settles, as an adb call that is slow to answer does.
  gate: Promise<void> | undefined;
  // why: a test sets this to hold every rule removal until it settles, as an adb call that is slow to answer does.
  closeGate: Promise<void> | undefined;
  // why: every device list a `sweep` was given, in order, so a test can tell what the daemon asked a platform's driver to sweep.
  readonly sweeps: (readonly SweptDevice[])[] = [];
  // why: a test sets this to hold every `sweep` until it settles, as an adb call that is slow to answer does.
  sweepGate: Promise<void> | undefined;
  // why: a test sets a device port's failure to make its `connect` refuse with that error, as a device that never answers does.
  readonly connectFailures = new Map<number, Error>();
  // why: a test sets this false to play a driver whose reverse sets no rule on the device, as the iOS simulator's does.
  holdsDeviceRule = true;
  readonly listening = new Set<number>();
  // why: the emulator port names a `connectEmulatorPort` from the worker reaches, each answered by a peer in `emulatorConnections`.
  readonly emulatorPortsListening = new Set<string>();
  readonly emulatorConnections: { readonly name: string; readonly peer: FakeTcpPeer }[] = [];
  readonly connections: { readonly devicePort: number; readonly peer: FakeTcpPeer }[] = [];
  readonly #reverses = new Map<number, FakeReverse>();
  #nextHostPort = 47_000;

  get reversed(): readonly number[] {
    return [...this.#reverses.keys()];
  }

  supports(): boolean {
    return true;
  }

  async sweep(devices: readonly SweptDevice[]): Promise<void> {
    this.sweeps.push(devices);
    await this.sweepGate;
  }

  async reverse(
    _device: unknown,
    devicePort: number,
    _signal?: AbortSignal,
  ): Promise<DeviceReverse> {
    await this.gate;
    const failure = this.failures.get(devicePort);
    if (failure !== undefined) throw failure;
    this.reverseLog.push(devicePort);
    const hostPort = this.#nextHostPort;
    this.#nextHostPort += 1;
    const reverse = new FakeReverse(
      hostPort,
      () => {
        this.#reverses.delete(devicePort);
      },
      () => this.closeFailure,
      () => this.closeGate,
      this.holdsDeviceRule,
    );
    this.#reverses.set(devicePort, reverse);
    return reverse;
  }

  async connect(_device: unknown, devicePort: number, _signal?: AbortSignal): Promise<TcpStream> {
    const failure = this.connectFailures.get(devicePort);
    if (failure !== undefined) throw failure;
    if (!this.listening.has(devicePort)) throw new DeviceTcpError("TUNNEL_FAILED", "closed");
    const peer = new FakeTcpPeer();
    this.connections.push({ devicePort, peer });
    return peer.stream;
  }

  // fallow-ignore-next-line unused-class-member -- called through the DeviceTcp interface by DriverCatalog.
  supportsEmulatorPort(): boolean {
    return true;
  }

  async connectEmulatorPort(
    _device: unknown,
    name: string,
    _signal?: AbortSignal,
  ): Promise<TcpStream> {
    if (!this.emulatorPortsListening.has(name)) throw new DeviceTcpError("TUNNEL_FAILED", "closed");
    const peer = new FakeTcpPeer();
    this.emulatorConnections.push({ name, peer });
    return peer.stream;
  }

  // fallow-ignore-next-line unused-class-member -- tests call it on fakes their test-* helpers build.
  openFromDevice(devicePort: number): FakeTcpPeer {
    const peer = new FakeTcpPeer();
    this.#reverses.get(devicePort)?.accept(peer.stream);
    return peer;
  }
}
