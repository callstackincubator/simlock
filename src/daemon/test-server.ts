import { IOS_DOWNLOAD_FLOOR_VERSION } from "../drivers/ios/testing.js";
import { testLeaseFiles } from "./test-lease-files.js";
import {
  testConfig as configWithDefaults,
  loadTestRegistry,
  openTestState,
  testComponentWiring,
  testStateOf,
} from "../core/testing.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket, connect } from "node:net";
import { expect } from "vitest";
import { FakeDriver } from "../driver-api/testing.js";
import type { StateDatabase } from "../state/index.js";
import { EventBus } from "../bus/index.js";
import { removeUsageRigs, ringEventHistory, usageRig, type UsageRig } from "../history/testing.js";
import { CleanupReaper, Nuke } from "../core/index.js";
import { createLiveSettings, type Config } from "../core/config/index.js";
import {
  type BackendRejection,
  type DriverRejection,
  type PassthroughCommand,
} from "../driver-api/index.js";
import { type ProtocolRange } from "../contract/protocol/index.js";
import { CryptoTokenSecrets } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { IpcError, NodeIpcTransport, type IpcConnection } from "../ports/link/index.js";
import { MemoryFilesystem, NodeFilesystem } from "../ports/filesystem/index.js";
import { FakeKeySetFetcher } from "../ports/keys/index.js";
import {
  FakeNpmCli,
  FakeUpdaterLauncher,
  type ReleaseCheck,
  resolveDaemonSocketPath,
} from "../ports/service/index.js";
import { NoopLogger, type Logger } from "../ports/logging/index.js";
import type {
  ProcessRunner,
  ProcessStreamOptions,
  StreamingProcessHandle,
  StreamingProcessResult,
} from "../ports/process/index.js";
import { DAEMON_PROTOCOL_VERSION } from "../daemon-protocol/index.js";
import { createConfigSettings } from "./settings.js";
import { DaemonEndpointHost, type ConnectionHost } from "./connection-host.js";
import { describeLeaseRequestFailure } from "./error-code.js";
import { ExecRuns } from "./exec-runs.js";
import { type Auth, createAuth, type SessionRoleResolver, tokensOwner } from "../auth/index.js";
import { openMemoryStateDatabase } from "../auth/testing.js";
import { DaemonServer } from "./server.js";
import { localMinuteOfDay, startAutoUpdate } from "./auto-update.js";
import type { StoredDatabases } from "./stored-databases.js";
import { workerUpdateControl } from "./update-control.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { createUpdateCoordinator } from "./update-coordinator.js";
import { startVersionCheck } from "./version-check.js";
import type { RelayTargets } from "./relay.js";
import { type PhysicalDeviceWatcher } from "../leasing/index.js";
import { createTestEngine } from "../leasing/testing.js";
import { removeDirectory } from "../test-support/remove-directory.js";

const gibibyte = 1024 ** 3;

interface Client {
  readonly socket: Socket;
  frames(): readonly ServerFrame[];
  nextFrame(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  request(type: string, payload: unknown, id?: string): Promise<ServerFrame>;
  send(contents: string): void;
  close(): Promise<void>;
}

export interface ServerFrame {
  readonly error?: { readonly code: string; readonly message: string; readonly details?: unknown };
  readonly id?: string | number | null;
  readonly ok?: boolean;
  readonly payload?: unknown;
  readonly push?:
    | "device-recovered"
    | "device-unhealthy"
    | "event"
    | "lease-lost"
    | "lease.heartbeat"
    | "output"
    | "progress"
    | "started"
    | "component-progress"
    | "seed-progress";
}

export const runningDaemons: DaemonServer[] = [];
export const temporaryDirectories: string[] = [];
const usageRigs: UsageRig[] = [];

export async function stopTestDaemons(): Promise<void> {
  await Promise.all(runningDaemons.splice(0).map((daemon) => daemon.stop("test")));
  await Promise.all(temporaryDirectories.splice(0).map((path) => removeDirectory(path)));
  await Promise.all(usageRigs.splice(0).map((rig) => rig.close()));
  await removeUsageRigs();
}

export async function createClientRetrying(socketPath: string, timeoutMs = 2_000): Promise<Client> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await createClient(socketPath);
    } catch (error: unknown) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

export function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

export function driveConnection(connection: IpcConnection): {
  request(type: string, payload: unknown): Promise<ServerFrame>;
} {
  let buffer = "";
  let nextId = 1;
  const waiters = new Map<number, (frame: ServerFrame) => void>();
  connection.onData((chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() === "") continue;
      const frame = JSON.parse(line) as ServerFrame;
      if (typeof frame.id !== "number") continue;
      const waiter = waiters.get(frame.id);
      waiters.delete(frame.id);
      waiter?.(frame);
    }
  });
  return {
    request: async (type, payload) => {
      const id = nextId++;
      const settled = new Promise<ServerFrame>((resolve) => waiters.set(id, resolve));
      await connection.write(`${JSON.stringify({ id, payload, type })}\n`);
      return settled;
    },
  };
}

export async function helloAs(
  client: Client,
  principal: string,
  capabilities?: Record<string, unknown>,
): Promise<void> {
  await expect(
    client.request("hello", {
      clientVersion: "test",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      principal,
      ...(capabilities === undefined ? {} : { capabilities }),
    }),
  ).resolves.toMatchObject({ ok: true });
}

// fallow-ignore-next-line complexity -- a test harness whose branches are all trivial optional-parameter defaulting.
export async function createHarness(
  options: {
    readonly estimateMs?: Partial<Record<"boot" | "provision", number>>;
    readonly withHistory?: boolean;
    readonly latencyMs?: Partial<Record<"makeReady" | "provision", number>>;
    readonly lease?: Partial<Config["lease"]>;
    readonly socketPath?: string;
    readonly start?: boolean;
    readonly clock?: FakeClock;
    readonly converge?: () => Promise<void>;
    readonly dispose?: () => void | Promise<void>;
    readonly driver?: FakeDriver;
    readonly driverRejections?: readonly DriverRejection[];
    readonly backendRejections?: readonly BackendRejection[];
    readonly logger?: Logger;
    readonly slimmableOsVersions?: readonly string[];
    readonly iosMaxDevices?: number;
    readonly settle?: () => Promise<void>;
    readonly physicalDeviceWatcher?: Pick<PhysicalDeviceWatcher, "dispose" | "start">;
    readonly beginStop?: () => void;
    readonly state?: StateDatabase;
    readonly stopAuxiliary?: () => Promise<void>;
    readonly adminSecret?: Auth["adminSecret"];
    readonly resolveRole?: SessionRoleResolver;
    readonly downloads?: Partial<Config["downloads"]>;
    readonly processRunner?: ProcessRunner;
    // why: the running config's `idle` and `diskPressure` are live holders and `settings.set` is wired over a memory file, as a worker's start does (ADR 0099 §3), so a test saves a live key and sees the engine and the reaper use it.
    readonly liveSettings?: boolean;
    // why: the warm pool is off by default (ADR 0101), so a test that needs it turns it on here.
    readonly warmPool?: Partial<Config["warmPool"]>;
    readonly host?: ConnectionHost;
    readonly protocolVersion?: ProtocolRange;
    readonly includeEnrollment?: boolean;
    readonly includeNuke?: boolean;
    readonly relayTargets?: RelayTargets;
    // why: `update.*` and the gateway join keys a worker reads at start; a worker with `update.auto` on starts the daily check and the tick, as `main.ts` does.
    readonly config?: {
      readonly update?: Partial<Config["update"]>;
      readonly gateway?: Partial<Config["gateway"]>;
    };
    readonly update?: {
      readonly npm: FakeNpmCli;
      readonly launcher: FakeUpdaterLauncher;
      readonly databases?: StoredDatabases;
      // why: absent, the check is off, as with `update.verify` false.
      readonly releaseCheck?: ReleaseCheck;
      readonly version: string;
      readonly packageRoot?: string;
      readonly otherRoleRunning?: boolean | (() => boolean);
      readonly localMinuteOfDay?: (epochMs: number) => number;
      readonly resultFile?: string | Error;
      // why: S1 as a previous run left it, so a test starts the daemon over a pending, finished or failed update.
      readonly autoUpdateFile?: string | Error;
      readonly logger?: Logger;
      readonly resultFileGate?: Promise<void>;
      // why: the first read of S1 returns what the file held, then waits, so a test can land a write between that read and what the start does with it.
      // why: the first write of S1 is held after it is asked for, so a test can land a rollout call while the start's own write is in flight.
      readonly autoUpdateWriteGate?: {
        readonly reached: () => void;
        readonly release: Promise<void>;
      };
      readonly autoUpdateReadGate?: {
        readonly reached: () => void;
        readonly release: Promise<void>;
      };
      readonly supervisor?: FakeProcessSupervisor;
      readonly lock?: string;
    };
  } = {},
) {
  const directory =
    options.socketPath === undefined ? await mkdtemp(join(tmpdir(), "simlock-daemon-")) : undefined;
  if (directory !== undefined) {
    temporaryDirectories.push(directory);
  }
  const socketPath = options.socketPath ?? resolveDaemonSocketPath(directory as string);
  const clock = options.clock ?? new FakeClock(1_000);
  const eventBus = new EventBus(clock);
  const state = options.state ?? (await openTestState());
  const history = options.withHistory === true ? await usageRig() : undefined;
  if (history !== undefined) usageRigs.push(history);
  const registry = await loadTestRegistry({
    clock,
    eventBus,
    idGenerator: sequence(),
    state,
  });
  const driver =
    options.driver ??
    new FakeDriver({
      availableOsVersions: ["26.5"],
      clock,
      ...(options.estimateMs === undefined ? {} : { estimateMs: options.estimateMs }),
      ...(options.latencyMs === undefined ? {} : { latencyMs: options.latencyMs }),
      platform: "ios",
      ...(options.slimmableOsVersions === undefined
        ? {}
        : { slimmableOsVersions: options.slimmableOsVersions }),
    });
  const defaultConfig = testServerConfig(options.lease, options.downloads, options.iosMaxDevices);
  const baseConfig: Config =
    options.warmPool === undefined
      ? defaultConfig
      : { ...defaultConfig, warmPool: { ...defaultConfig.warmPool, ...options.warmPool } };
  const live = options.liveSettings === true ? createLiveSettings(baseConfig) : undefined;
  const settingsFilesystem = new MemoryFilesystem();
  if (live !== undefined) await settingsFilesystem.mkdirp("/cfg");
  const configured: Config = {
    ...baseConfig,
    update: { ...baseConfig.update, ...options.config?.update },
    gateway: { ...baseConfig.gateway, ...options.config?.gateway },
  };
  const config: Config =
    live === undefined
      ? configured
      : { ...configured, idle: live.idle, diskPressure: live.diskPressure };
  const unreadable =
    options.update?.resultFile instanceof Error ? options.update.resultFile : undefined;
  const resultFileGate = options.update?.resultFileGate;
  const autoUnreadable =
    options.update?.autoUpdateFile instanceof Error ? options.update.autoUpdateFile : undefined;
  const autoReadGate = options.update?.autoUpdateReadGate;
  const autoWriteGate = options.update?.autoUpdateWriteGate;
  let autoReadGated = false;
  // why: the first write of S1 is the harness seeding the file the test asked for, so the gate holds the second.
  let autoWrites = 0;
  const updateFilesystem =
    unreadable === undefined &&
    resultFileGate === undefined &&
    autoUnreadable === undefined &&
    autoReadGate === undefined &&
    autoWriteGate === undefined
      ? new MemoryFilesystem()
      : new (class extends MemoryFilesystem {
          override async writeFileAtomic(...args: Parameters<MemoryFilesystem["writeFileAtomic"]>) {
            if (
              args[0].replaceAll("\\", "/") === "/data/auto-update.json" &&
              autoWriteGate !== undefined
            ) {
              autoWrites += 1;
              if (autoWrites === 2) {
                autoWriteGate.reached();
                await autoWriteGate.release;
              }
            }
            return super.writeFileAtomic(...args);
          }

          override async readFile(...args: Parameters<MemoryFilesystem["readFile"]>) {
            if (args[0].replaceAll("\\", "/") === "/data/update-result.json") {
              await resultFileGate;
              if (unreadable !== undefined) throw unreadable;
            }
            if (args[0].replaceAll("\\", "/") === "/data/auto-update.json" && autoUnreadable) {
              throw autoUnreadable;
            }
            const read = await super.readFile(...args);
            if (
              args[0].replaceAll("\\", "/") === "/data/auto-update.json" &&
              autoReadGate !== undefined &&
              !autoReadGated
            ) {
              autoReadGated = true;
              autoReadGate.reached();
              await autoReadGate.release;
            }
            return read;
          }
        })();
  for (const path of ["/opt", "/opt/simlock", "/src", "/src/simlock", "/data"]) {
    await updateFilesystem.mkdir(path);
  }
  if (options.update?.lock !== undefined) {
    await updateFilesystem.mkdirp("/home/simlock");
    await updateFilesystem.writeFileAtomic("/home/simlock/updater.json", options.update.lock);
  }
  if (typeof options.update?.resultFile === "string") {
    await updateFilesystem.writeFileAtomic("/data/update-result.json", options.update.resultFile);
  }
  if (typeof options.update?.autoUpdateFile === "string") {
    await updateFilesystem.writeFileAtomic("/data/auto-update.json", options.update.autoUpdateFile);
  }
  const autoOn = options.update !== undefined && config.update.auto !== "off";
  const versionCheck =
    options.update === undefined || !autoOn
      ? undefined
      : startVersionCheck({
          npm: options.update.npm,
          clock,
          logger: new NoopLogger(),
          enabled: config.update.check,
          auto: {
            policy: config.update.auto as "latest" | "patch",
            minAgeMs: config.update.minAgeMs,
            running: options.update.version,
          },
        });
  const wiring = testComponentWiring({
    clock: clock,
    drivers: [driver],
    eventBus: eventBus,
    registry: registry,
  });
  const engine = createTestEngine({
    ...wiring,
    clock,
    config,
    describeFailure: describeLeaseRequestFailure,
    drivers: [driver],
    eventBus,
    idGenerator: sequence(),
    registry,
    state: testStateOf(registry),
    systemStats: new FakeSystemStats({
      cpuCount: 8,
      totalRamBytes: 32 * gibibyte,
    }),
  });
  const reaper = new CleanupReaper({
    clock,
    config,
    eventBus,
    executor: engine.cleanup,
    filesystem: new MemoryFilesystem(),
    registry,
  });
  // why: the worker starts the settler after the warm pool, so an operator's `seed.make` has a check to run.
  engine.core.seedSettler.start();
  let autoUpdate: ReturnType<typeof startAutoUpdate> | undefined;
  let updateCoordinator: ReturnType<typeof createUpdateCoordinator> | undefined;
  const daemon = new DaemonServer({
    ...(options.adminSecret === undefined ? {} : { adminSecret: options.adminSecret }),
    capacity: engine,
    warmPool: engine,
    deviceModes: engine,
    catalog: engine,
    seeds: {
      resolveSeedSpec: (request) => engine.leasing.resolveSeedSpec(request),
      iosDownloadFloor: IOS_DOWNLOAD_FLOOR_VERSION,
      oldestRuntime: async () => undefined,
      settler: engine.core.seedSettler,
    },
    ...(live === undefined
      ? {}
      : {
          settings: createConfigSettings({
            configPath: "/cfg/config.json",
            dataDirectory: "/data",
            eventBus,
            filesystem: settingsFilesystem,
            layerOptions: {
              role: "worker",
              systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
            },
            live,
            logger: { debug: () => {}, info: () => {}, warn: () => {} },
            role: "worker",
            running: config,
            version: "0.0.0-test",
          }),
        }),
    ...(options.includeEnrollment === true ? { enrollment: engine.core.enrollment } : {}),
    ...(options.includeNuke === true ? { nuke: new Nuke({ executor: engine, registry }) } : {}),
    instanceId: "instance-test",
    clock,
    components: wiring.components,
    config,
    ...(options.converge === undefined ? {} : { converge: options.converge }),
    ...(options.relayTargets === undefined ? {} : { relayTargets: options.relayTargets }),
    ...(options.backendRejections === undefined
      ? {}
      : { backendRejections: options.backendRejections }),
    ...(options.driverRejections === undefined
      ? {}
      : { driverRejections: options.driverRejections }),
    defaultRequesterId: "test-process",
    eventBus,
    eventHistory: history?.history ?? ringEventHistory(eventBus),
    ...(history === undefined ? {} : { historyPath: history.historyPath }),
    host:
      options.host ??
      new DaemonEndpointHost({
        connector: new NodeIpcTransport(),
        endpoint: socketPath,
        filesystem: new NodeFilesystem(),
        listenerFactory: new NodeIpcTransport(),
      }),
    hostFacts: () => ({ arch: "arm64", os: "macOS", osVersion: "15.5", tools: [] }),
    leases: engine,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    passthrough: engine,
    leaseFiles: testLeaseFiles,
    execRuns: new ExecRuns(clock),
    ...(options.processRunner === undefined ? {} : { processRunner: options.processRunner }),
    ...(options.protocolVersion === undefined ? {} : { protocolVersion: options.protocolVersion }),
    queue: engine,
    ...(options.physicalDeviceWatcher === undefined
      ? {}
      : { physicalDeviceWatcher: options.physicalDeviceWatcher as PhysicalDeviceWatcher }),
    reaper,
    registry,
    resolveRole: options.resolveRole ?? { resolve: () => "admin" },
    settle: options.settle ?? (async () => engine.settle()),
    ...(options.dispose === undefined && !autoOn
      ? {}
      : {
          dispose: async () => {
            autoUpdate?.dispose();
            versionCheck?.dispose();
            await options.dispose?.();
          },
        }),
    ...(options.beginStop === undefined && !autoOn
      ? {}
      : {
          beginStop: () => {
            autoUpdate?.dispose();
            options.beginStop?.();
          },
        }),
    ...(options.stopAuxiliary === undefined ? {} : { stopAuxiliary: options.stopAuxiliary }),
    ...(options.update === undefined
      ? {}
      : {
          update: (updateCoordinator = createUpdateCoordinator({
            npm: options.update.npm,
            latestVersion: () => versionCheck?.latest() ?? null,
            databases: options.update.databases ?? (async () => []),
            releaseCheck: options.update.releaseCheck ?? null,
            launcher: options.update.launcher,
            settings: { fileProblem: async () => undefined },
            logger: options.update.logger ?? new NoopLogger(),
            leasing: engine.leasing,
            registry,
            eventBus,
            clock,
            version: options.update.version,
            filesystem: updateFilesystem,
            dataDirectory: "/data",
            otherRoleRunning: async () => {
              const running = options.update?.otherRoleRunning ?? false;
              return typeof running === "function" ? running() : running;
            },
            packageRoot: options.update.packageRoot ?? "/opt/simlock",
            simlockHome: "/home/simlock",
            supervisor: options.update.supervisor ?? new FakeProcessSupervisor(),
            role: "worker",
            logPath: "/data/daemon.log",
            pid: 4242,
          })),
          updateControl: workerUpdateControl({
            autoUpdate: () => autoUpdate,
            clock,
            config,
            coordinator: updateCoordinator,
          }),
        }),
    version: options.update?.version ?? "test",
  });
  runningDaemons.push(daemon);
  if (versionCheck !== undefined && updateCoordinator !== undefined) {
    autoUpdate = startAutoUpdate({
      clock,
      config,
      eventBus,
      logger: options.update?.logger ?? new NoopLogger(),
      localMinuteOfDay: options.update?.localMinuteOfDay ?? localMinuteOfDay,
      pick: () => versionCheck.pick(),
      leasing: engine.leasing,
      coordinator: updateCoordinator,
      operatorWorkRunning: () => wiring.components.busy || engine.core.nuke.busy,
      version: options.update?.version ?? "test",
    });
  }
  if (options.start ?? true) {
    await daemon.start();
  }

  return {
    clock,
    config,
    daemon,
    directory,
    driver,
    engine,
    eventBus,
    registry,
    socketPath,
    state,
    updateCoordinator,
    updateFilesystem,
  };
}

export class SingleConnectionHost implements ConnectionHost {
  readonly endpoint = "memory://test";

  constructor(private readonly connection: BlockingConnection) {}

  async start(accept: (connection: IpcConnection) => void): Promise<void> {
    accept(this.connection);
  }

  async stop(): Promise<void> {}
}

export class BlockingConnection implements IpcConnection {
  readonly closed = false;
  readonly frames: Record<string, unknown>[] = [];
  #blocked = false;
  #hungUp = false;
  #pending: Array<() => void> = [];
  #dataListeners = new Set<(chunk: string) => void>();

  onData(listener: (chunk: string) => void): () => void {
    this.#dataListeners.add(listener);
    return () => this.#dataListeners.delete(listener);
  }

  onClose(): () => void {
    return () => {};
  }

  onError(): () => void {
    return () => {};
  }

  async write(contents: string): Promise<void> {
    for (const line of contents.split("\n")) {
      if (line.trim() !== "") this.frames.push(JSON.parse(line) as Record<string, unknown>);
    }
    if (this.#hungUp) {
      throw new IpcError("unknown", "This socket has been ended by the other party", "EPIPE");
    }
    if (!this.#blocked) return;
    await new Promise<void>((resolve) => this.#pending.push(resolve));
  }

  async close(): Promise<void> {}

  block(): void {
    this.#blocked = true;
  }

  hangUp(): void {
    this.#hungUp = true;
  }

  releaseAll(): void {
    this.#blocked = false;
    const pending = this.#pending;
    this.#pending = [];
    for (const resolve of pending) resolve();
  }

  async request(payload: unknown, type: string, id = type): Promise<ServerFrame> {
    for (const listener of this.#dataListeners) {
      listener(`${JSON.stringify({ id, payload, type })}\n`);
    }
    await waitFor(() => this.frames.some((frame) => frame.id === id));
    return this.frames.find((frame) => frame.id === id) as ServerFrame;
  }
}

export function passthroughDriver(clock: FakeClock): FakeDriver {
  return passthroughFake({
    availableOsVersions: ["26.5"],
    clock,
    passthrough: (args: readonly string[]) => ({
      args: ["--set", "/root", ...args],
      command: "simctl",
      env: {},
    }),
    passthroughTools: ["simctl"],
    platform: "ios",
  });
}

interface PassthroughFakeOptions {
  readonly availableOsVersions: readonly string[];
  readonly clock: FakeClock;
  readonly passthrough: (args: readonly string[]) => PassthroughCommand;
  readonly passthroughTools: readonly string[];
  readonly platform: "android" | "ios";
}

/** why: the tests here build their command from the arguments alone, so this one place drops the tool and the device. */
export function passthroughFake(options: PassthroughFakeOptions): FakeDriver {
  const { passthrough, ...rest } = options;
  return new FakeDriver({
    ...rest,
    passthrough: (_tool, _device, args) => passthrough(args),
  });
}

/** why: a rejection names every tool its driver would have answered to. */
export function rejectionNaming(
  rejection: DriverRejection,
  passthroughTools: readonly string[],
): DriverRejection {
  return { ...rejection, passthroughTools };
}

export class ControllableStreamingRunner implements ProcessRunner {
  handle: ControllableStreamingHandle | undefined;

  run(): Promise<never> {
    throw new Error("not used");
  }

  spawn(): never {
    throw new Error("not used");
  }

  spawnStreaming(
    _command: string,
    _args: readonly string[],
    options: ProcessStreamOptions,
  ): StreamingProcessHandle {
    this.handle = new ControllableStreamingHandle(
      options.output === "bytes"
        ? (stream, chunk) => options.onChunk(stream, new TextEncoder().encode(chunk))
        : options.onChunk,
    );
    return this.handle;
  }
}

class ControllableStreamingHandle implements StreamingProcessHandle {
  readonly pid = 4_242;
  settled = false;
  readonly #result: Promise<StreamingProcessResult>;
  #resolve!: (result: StreamingProcessResult) => void;

  constructor(
    private readonly onChunk: (stream: "stdout" | "stderr", chunk: string) => void | Promise<void>,
  ) {
    this.#result = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  emit(stream: "stdout" | "stderr", chunk: string): void | Promise<void> {
    return this.onChunk(stream, chunk);
  }

  finish(code: number): void {
    this.settled = true;
    this.#resolve({ code, signal: null });
  }

  get exited(): boolean {
    return this.settled;
  }

  kill(): void {
    this.finish(0);
  }

  wait(): Promise<StreamingProcessResult> {
    return this.#result;
  }
}

export async function waitFor(condition: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for a condition");
}

export async function createClient(socketPath: string): Promise<Client> {
  const socket = connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  let buffer = "";
  const frames: ServerFrame[] = [];
  const waiters: Array<{
    readonly predicate: (frame: ServerFrame) => boolean;
    readonly resolve: (frame: ServerFrame) => void;
  }> = [];
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const frame = JSON.parse(line) as ServerFrame;
      const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame));
      const waiter = waiterIndex < 0 ? undefined : waiters.splice(waiterIndex, 1)[0];
      if (waiter === undefined) {
        frames.push(frame);
      } else {
        waiter.resolve(frame);
      }
    }
  });
  socket.on("error", () => undefined);

  const nextFrame = (predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame> => {
    const frameIndex = frames.findIndex(predicate);
    if (frameIndex >= 0) {
      const frame = frames.splice(frameIndex, 1)[0];
      return Promise.resolve(frame as ServerFrame);
    }
    return new Promise((resolve) => waiters.push({ predicate, resolve }));
  };

  let nextRequestId = 1;
  return {
    socket,
    frames: () => [...frames],
    nextFrame,
    async request(type, payload, id = `request-${nextRequestId++}`) {
      const response = nextFrame((frame) => frame.id === id);
      socket.write(`${JSON.stringify({ id, payload, type })}\n`);
      return response;
    },
    send(contents) {
      socket.write(contents);
    },
    async close() {
      await new Promise<void>((resolve) => {
        socket.once("close", resolve);
        socket.destroy();
      });
    },
  };
}

export async function hello(client: Client, capabilities?: Record<string, unknown>): Promise<void> {
  await expect(
    client.request("hello", {
      clientVersion: "test",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      ...(capabilities === undefined ? {} : { capabilities }),
    }),
  ).resolves.toMatchObject({
    ok: true,
  });
}

export function leaseIdOf(frame: ServerFrame): string {
  return (frame.payload as { readonly lease: { readonly id: string } }).lease.id;
}

export async function flush(): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    await Promise.resolve();
  }
}

function sequence() {
  let next = 1;
  return { generate: () => `${next++}` };
}

export function testServerConfig(
  leaseOverrides?: Partial<Config["lease"]>,
  downloadsOverrides?: Partial<Config["downloads"]>,
  iosMaxDevices = 1,
): Config {
  return configWithDefaults({
    capacity: {
      strategy: "resource",
      config: {
        limits: {
          android: { maxDevices: 1, maxRunning: 1 },
          ios: { maxDevices: iosMaxDevices, maxRunning: iosMaxDevices },
          maxRunning: iosMaxDevices + 1,
        },
        ramBudget: { androidBytesPerDevice: 4 * gibibyte, iosBytesPerDevice: gibibyte },
      },
    },
    ...(downloadsOverrides === undefined ? {} : { downloads: downloadsOverrides }),
    eventBuffer: { capacity: 100 },
    http: { enabled: false, port: 4700 },
    idle: { deleteAfterMs: 60_000, shutdownAfterMs: 10_000 },
    lease: { defaultTtlMs: 60_000, maxTtlMs: 3_600_000, ...leaseOverrides },
    warmPool: { maxConcurrentBoots: 1 },
  });
}

export async function adminAuth(
  filesystem: MemoryFilesystem,
  secrets: CryptoTokenSecrets,
): Promise<Auth> {
  return createAuth({
    config: { enabled: false, host: "127.0.0.1", port: 4700 },
    dataDirectory: "/",
    database: (await openMemoryStateDatabase([tokensOwner])).database,
    filesystem,
    secrets,
    idGenerator: { generate: () => "id" },
    clock: new FakeClock(1_000),
    logger: new NoopLogger(),
    keySetFetcher: new FakeKeySetFetcher(),
  });
}
