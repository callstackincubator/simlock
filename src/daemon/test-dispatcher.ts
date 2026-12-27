import { IOS_DOWNLOAD_FLOOR_VERSION } from "../drivers/ios/testing.js";
import { GatewayUpdateHold } from "./gateway-update-hold.js";
import { testLeaseFiles } from "./test-lease-files.js";
import {
  testConfig as configWithDefaults,
  loadTestRegistry,
  readyTransitionUpdate,
  openTestState,
  testComponentWiring,
  testStateOf,
} from "../core/testing.js";
import { FakeDriver, type FakeDriverOptions } from "../driver-api/testing.js";
import type { StateDatabase } from "../state/index.js";
import { EventBus } from "../bus/index.js";
import type { EventHistoryHandle } from "../history/index.js";
import { ringEventHistory } from "../history/testing.js";
import {
  CleanupReaper,
  ComponentInstaller,
  Doctor,
  type HostFacts,
  Nuke,
  type CatalogReader,
  type MemoryPressureReader,
  type PassthroughResolver,
} from "../core/index.js";
import { type Config } from "../core/config/index.js";
import { type LatestPresence } from "../core/presence/index.js";
import { PassthroughRefusedError, type Driver, type VirtualSpec } from "../driver-api/index.js";
import { businessEvent } from "../test-support/events.js";

type MemoryPressureStep = "none" | "warming-paused" | "new-devices-paused";
import { CryptoTokenSecrets } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeKeySetFetcher } from "../ports/keys/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import { createAuth, handoversOwner, tokensOwner } from "../auth/index.js";
import { openMemoryStateDatabase } from "../auth/testing.js";
import { type DispatcherOptions, Dispatcher } from "./dispatcher.js";
import type { DispatchSession } from "../dispatch/index.js";
import { describeLeaseRequestFailure } from "./error-code.js";
import { ExecRuns } from "./exec-runs.js";
import { deviceModeWiring } from "./worker-composition.js";
import { createTestEngine, type TestEngine } from "../leasing/testing.js";

/** why: a driver that offers the seed verbs a test scripts, as the real drivers do; `FakeDriver` offers none. */
class SeedingDriver extends FakeDriver {
  constructor(
    options: FakeDriverOptions,
    private readonly verbs: Required<Pick<Driver, "ensureSeed" | "settleSeed">>,
  ) {
    super(options);
  }

  ensureSeed(spec: VirtualSpec) {
    return this.verbs.ensureSeed(spec);
  }

  settleSeed(sourceId: string, options: { readonly signal: AbortSignal }) {
    return this.verbs.settleSeed(sourceId, options);
  }
}

export const gibibyte = 1024 ** 3;

export const HOST_SYSTEM = { arch: "arm64", os: "macOS", osVersion: "15.5" };

function resolvePassthroughOverride(
  engine: TestEngine,
  override: PassthroughResolver | undefined,
): PassthroughResolver {
  return override ?? engine;
}

function stallOptions(
  engine: TestEngine,
  driver: FakeDriver,
  overrides: {
    readonly claims?: { isClaimed(deviceId: string): boolean };
    readonly otherStallDrivers?: readonly FakeDriver[];
  },
) {
  return {
    claims: overrides.claims ?? engine.claimReader,
    drivers: [...(overrides.otherStallDrivers ?? []), driver],
  };
}

function resolveEventHistoryOverride(
  eventBus: EventBus,
  override: Pick<EventHistoryHandle, "replay" | "replayPage" | "status"> | undefined,
): Pick<EventHistoryHandle, "replay" | "replayPage" | "status"> {
  return override ?? ringEventHistory(eventBus);
}

function fakePassthroughOptions(
  tool: string | undefined,
  contextSink: unknown[] | undefined,
): Partial<FakeDriverOptions> {
  if (tool === undefined) return {};
  const options = {
    passthrough: (_tool: string, _device: unknown, args: readonly string[], context?: unknown) => {
      contextSink?.push(context);
      if (args.includes("delete")) {
        throw new PassthroughRefusedError(
          tool,
          "Refusing `simlock simctl delete`: use `simlock release` instead.",
        );
      }
      return {
        args: ["--set", "/root", ...args],
        command: tool,
        env: { SIMLOCK_SCOPED: "1" },
      };
    },
    passthroughTools: [tool],
  };
  return options;
}

function withGateway(
  config: Config,
  gateway: Partial<Pick<Config["gateway"], "label" | "localLeases" | "url">>,
): Config {
  return { ...config, gateway: { ...config.gateway, ...gateway } };
}

function withVirtualDevices(
  config: Config,
  virtualDevices: Readonly<Partial<Record<"ios" | "android", boolean>>> | undefined,
): Config {
  return {
    ...config,
    android: { ...config.android, virtualDevices: virtualDevices?.android ?? true },
    ios: { ...config.ios, virtualDevices: virtualDevices?.ios ?? true },
  };
}

function withHttp(config: Config, http: Config["http"] | undefined): Config {
  return http === undefined ? config : { ...config, http };
}

export interface SeededPhysicalDevice {
  readonly createdAt: number;
  readonly driverDeviceId: string;
  readonly enrolledApps: readonly string[];
  readonly id: string;
  readonly lastLeaseEndedAt?: number;
  readonly reclaimingSince?: number;
  readonly spec: { readonly class: string; readonly model: string; readonly osVersion: string };
  readonly state: string;
}

function seedPhysicalDevices(state: StateDatabase, devices: readonly SeededPhysicalDevice[]): void {
  for (const device of devices) {
    state.database
      .prepare(
        "INSERT INTO devices (id, platform, physical, driver_device_id, state, model, os_version, class, created_at, last_lease_ended_at, reclaiming_since) VALUES (?, 'ios', 1, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        device.id,
        device.driverDeviceId,
        device.state,
        device.spec.model,
        device.spec.osVersion,
        device.spec.class,
        device.createdAt,
        device.lastLeaseEndedAt ?? null,
        device.reclaimingSince ?? null,
      );
    device.enrolledApps.forEach((app, position) => {
      state.database
        .prepare("INSERT INTO device_enrolled_apps (device_id, position, app) VALUES (?, ?, ?)")
        .run(device.id, position, app);
    });
  }
}

// fallow-ignore-next-line complexity -- one test harness builder; each option is a plain pass-through to a collaborator.
export async function buildDispatcher(
  overrides: {
    readonly downloadsPolicy?: Config["downloads"]["policy"];
    readonly driverOptions?: Partial<FakeDriverOptions>;
    /** why: the oldest runtime each model's own range reaches, as the iOS driver reports it to `seed.make`'s refusal; a model not listed has none. */
    readonly oldestRuntimes?: Readonly<Record<string, string | Error>>;
    readonly awaitReady?: () => Promise<void>;
    readonly catalog?: CatalogReader;
    readonly includeNuke?: boolean;
    readonly warmKinds?: DispatcherOptions["warmKinds"];
    readonly includeEnrollment?: boolean;
    readonly passthroughTool?: string;
    readonly lease?: Partial<Config["lease"]>;
    readonly processRunner?: ProcessRunner;
    /** why: the lease's device input `device.rotate` writes to. */
    readonly inputs?: DispatcherOptions["inputs"];
    readonly leaseFiles?: DispatcherOptions["leaseFiles"];
    readonly exec?: Partial<Config["exec"]>;
    readonly passthroughContextSink?: unknown[];
    readonly clock?: FakeClock;
    readonly passthroughOverride?: PassthroughResolver;
    readonly execEnv?: NodeJS.ProcessEnv;
    readonly eventHistory?: Pick<EventHistoryHandle, "replay" | "replayPage" | "status">;
    readonly historyPath?: string;
    readonly withoutTokens?: boolean;
    /** why: a daemon wired without the baseline service. */
    readonly withoutBaselines?: boolean;
    readonly hostFacts?: () => HostFacts;
    readonly capacity?: Config["capacity"];
    /** why: the worker's memory pressure step at the start; a test changes it with `setMemoryPressure`. */
    readonly memoryPressureStep?: MemoryPressureStep;
    readonly warmPool?: Partial<Config["warmPool"]>;
    /** why: the free disk bytes below which the worker is under disk pressure; a test sets it above what the memory filesystem reports to put the worker there. */
    readonly diskPressureThreshold?: number;
    /** why: the `ios.defaultMode` `catalog.get` reports. */
    readonly iosDefaultMode?: "slim" | "full";
    /** why: the `ios.modes` the worker serves; the default mode and the leasing engine follow it as the loader and the daemon's wiring do (ADR 0082 §1). */
    readonly iosModes?: readonly ("slim" | "full")[];
    /** why: the `android.defaultImageTag` `config.get` reports. */
    readonly androidDefaultImageTag?: string;
    /** why: the `<platform>.virtualTags` `catalog.get` reports (ADR 0092 §2). */
    readonly virtualTags?: Readonly<Partial<Record<"ios" | "android", readonly string[]>>>;
    /** why: the ids of every backend the registry defines, as the daemon passes them. */
    readonly backendIds?: readonly string[];
    /** why: a platform a test turns `<platform>.virtualDevices` off for (ADR 0084). */
    readonly virtualDevices?: Readonly<Partial<Record<"ios" | "android", boolean>>>;
    /** why: the two boot deadlines `config.get` reports. */
    readonly bootTimeouts?: { readonly iosFull: number; readonly android: number };
    /** why: the seed verbs the worker's driver offers, scripted by the test. */
    readonly seedVerbs?: Required<Pick<Driver, "ensureSeed" | "settleSeed">>;
    readonly components?: Pick<
      ComponentInstaller,
      "available" | "claimProvision" | "inProgress" | "install" | "list" | "remove"
    >;
    /** why: what a worker with a gateway says of it; absent, the worker has none. */
    readonly gatewayState?: DispatcherOptions["gatewayState"];
    readonly health?: "starting" | "running" | "failed";
    readonly gatewayLabel?: string;
    /** why: a joined worker's `gateway.url` and `gateway.localLeases`, for a test of a worker that denies local leases. */
    readonly gatewayJoin?: { readonly url: string; readonly localLeases?: "allow" | "deny" };
    readonly http?: Config["http"];
    /** why: the Node `doctor` judges; absent, one newer than any list, so no report depends on this machine's. */
    readonly nodeVersion?: string;
    readonly claims?: { isClaimed(deviceId: string): boolean };
    readonly otherStallDrivers?: readonly FakeDriver[];
    /** why: a second platform's driver for the leasing engine, for a test that leases on both. */
    readonly extraDrivers?: readonly Driver[];
    readonly engine?: Pick<
      Parameters<typeof createTestEngine>[0],
      "defaultImageTags" | "defaultModes" | "logger" | "modelPreferences"
    >;
    readonly physicalDevices?: readonly SeededPhysicalDevice[];
    /** why: the tables a test needs for rows that name no backend (`namingDeviceDataTables`). */
    readonly deviceData?: Parameters<typeof loadTestRegistry>[0]["deviceData"];
    /** why: rows a test writes to `state.db` before the registry loads. */
    readonly seedState?: (state: StateDatabase) => void;
    /** why: the `state.db` of an earlier build, for a test that restarts the daemon on it. */
    readonly state?: StateDatabase;
    readonly presence?: (driverDeviceId: string) => LatestPresence | undefined;
    readonly deviceCpu?: DispatcherOptions["deviceCpu"];
    readonly capabilitySources?: DispatcherOptions["capabilitySources"];
    readonly load?: DispatcherOptions["load"];
    readonly driverRejections?: ConstructorParameters<typeof Doctor>[0]["driverRejections"];
  } = {},
) {
  const clock = overrides.clock ?? new FakeClock(1_000);
  const eventBus = new EventBus(clock);
  let pressureStep = overrides.memoryPressureStep;
  const memoryPressure: MemoryPressureReader = {
    current: () =>
      pressureStep === undefined ? undefined : { readingAt: clock.now(), step: pressureStep },
    onReading: () => () => undefined,
  };
  const filesystem = new MemoryFilesystem();
  const state = overrides.state ?? (await openTestState());
  seedPhysicalDevices(state, overrides.physicalDevices ?? []);
  overrides.seedState?.(state);
  const registry = await loadTestRegistry({
    clock,
    deviceData: overrides.deviceData,
    eventBus,
    idGenerator: sequence(),
    state,
  });
  const driverOptions: FakeDriverOptions = {
    availableOsVersions: ["26.5"],
    clock,
    platform: "ios",
    ...overrides.driverOptions,
    ...fakePassthroughOptions(overrides.passthroughTool, overrides.passthroughContextSink),
  };
  const driver =
    overrides.seedVerbs === undefined
      ? new FakeDriver(driverOptions)
      : new SeedingDriver(driverOptions, overrides.seedVerbs);
  const baseConfig = withHttp(
    withGateway(
      testConfig(
        overrides.downloadsPolicy,
        overrides.lease ?? {},
        overrides.exec ?? {},
        overrides.capacity,
      ),
      {
        ...(overrides.gatewayLabel === undefined ? {} : { label: overrides.gatewayLabel }),
        ...overrides.gatewayJoin,
      },
    ),
    overrides.http,
  );
  const modes = overrides.iosModes;
  const ios: Config["ios"] = {
    ...baseConfig.ios,
    ...(modes === undefined ? {} : { modes }),
    ...(overrides.virtualTags?.ios === undefined ? {} : { virtualTags: overrides.virtualTags.ios }),
    ...(overrides.iosDefaultMode === undefined
      ? modes?.length === 1
        ? { defaultMode: modes[0]! }
        : {}
      : { defaultMode: overrides.iosDefaultMode }),
    ...(overrides.bootTimeouts === undefined
      ? {}
      : { full: { bootTimeoutMs: overrides.bootTimeouts.iosFull } }),
  };
  const config: Config = withVirtualDevices(
    {
      ...baseConfig,
      ...(overrides.androidDefaultImageTag === undefined &&
      overrides.virtualTags?.android === undefined
        ? {}
        : {
            android: {
              ...baseConfig.android,
              ...(overrides.androidDefaultImageTag === undefined
                ? {}
                : { defaultImageTag: overrides.androidDefaultImageTag }),
              ...(overrides.virtualTags?.android === undefined
                ? {}
                : { virtualTags: overrides.virtualTags.android }),
            },
          }),
      warmPool: { ...baseConfig.warmPool, ...overrides.warmPool },
      ...(overrides.diskPressureThreshold === undefined
        ? {}
        : { diskPressure: { freeBytesThreshold: overrides.diskPressureThreshold } }),
      ios,
      ...(overrides.bootTimeouts === undefined
        ? {}
        : { android: { ...baseConfig.android, bootTimeoutMs: overrides.bootTimeouts.android } }),
    },
    overrides.virtualDevices,
  );
  const wiring = testComponentWiring({
    clock: clock,
    components: overrides.components,
    drivers: [driver, ...(overrides.extraDrivers ?? [])],
    eventBus: eventBus,
    registry: registry,
  });
  const execRuns = new ExecRuns(clock);
  const engine = createTestEngine({
    ...wiring,
    clock,
    config,
    describeFailure: describeLeaseRequestFailure,
    ...(overrides.iosModes === undefined
      ? {}
      : {
          defaultModes: deviceModeWiring(config).defaultModes,
          servedModes: { ios: config.ios.modes },
        }),
    ...overrides.engine,
    drivers: [driver, ...(overrides.extraDrivers ?? [])],
    eventBus,
    idGenerator: sequence(),
    // why: only a test that runs commands needs them ended with their lease; every other keeps leasing's shorter path with no participant.
    ...(overrides.processRunner === undefined ? {} : { leaseEndParticipants: [execRuns.leaseEnd] }),
    memoryPressure,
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
    filesystem,
    registry,
  });
  const doctor = new Doctor({
    baselines: engine.core.baselines,
    decisions: wiring.decisions,
    claims: engine.claimReader,
    clock,
    config,
    drivers: [driver],
    ...(overrides.driverRejections === undefined
      ? {}
      : { driverRejections: overrides.driverRejections }),
    eventBus,
    leaseExpirer: engine,
    quarantine: engine.core.quarantine,
    registry,
  });
  const { handovers, tokens } = createAuth({
    clock,
    config: { enabled: false, host: "127.0.0.1", port: 4700 },
    dataDirectory: "/",
    database: (await openMemoryStateDatabase([tokensOwner, handoversOwner])).database,
    filesystem,
    idGenerator: sequence(),
    keySetFetcher: new FakeKeySetFetcher(),
    logger: new NoopLogger(),
    secrets: new CryptoTokenSecrets(),
  });
  const dispatcher = new Dispatcher({
    nodeVersion: overrides.nodeVersion ?? "99.0.0",
    awaitReady: overrides.awaitReady ?? (() => Promise.resolve()),
    ...(overrides.capabilitySources === undefined
      ? {}
      : { capabilitySources: overrides.capabilitySources }),
    capacity: engine,
    warmPool: engine,
    ...(overrides.withoutBaselines === true ? {} : { baselines: engine.core.baselines }),
    deviceModes: engine,
    catalog: overrides.catalog ?? engine,
    ...(overrides.backendIds === undefined ? {} : { backendIds: overrides.backendIds }),
    clock,
    components: wiring.components,
    config,
    doctor,
    eventBus,
    eventHistory: resolveEventHistoryOverride(eventBus, overrides.eventHistory),
    ...(overrides.historyPath === undefined ? {} : { historyPath: overrides.historyPath }),
    ...(overrides.gatewayState === undefined ? {} : { gatewayState: overrides.gatewayState }),
    gatewayUpdateHold: new GatewayUpdateHold({
      leasing: engine.leasing,
      updating: () => false,
      operatorWorkRunning: () => wiring.components.inProgress().length > 0,
    }),
    health: () => overrides.health ?? "running",
    hostFacts: overrides.hostFacts ?? (() => ({ ...HOST_SYSTEM, tools: [] })),
    instanceId: "instance-1",
    leases: engine,
    ...(overrides.load === undefined ? {} : { load: overrides.load }),
    ...(overrides.includeNuke === true ? { nuke: new Nuke({ executor: engine, registry }) } : {}),
    seeds: {
      resolveSeedSpec: (request) => engine.leasing.resolveSeedSpec(request),
      iosDownloadFloor: IOS_DOWNLOAD_FLOOR_VERSION,
      oldestRuntime: async (_platform, model) => {
        const answer = overrides.oldestRuntimes?.[model];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      settler: engine.core.seedSettler,
    },
    ...(overrides.warmKinds === undefined ? {} : { warmKinds: overrides.warmKinds }),
    ...(overrides.includeEnrollment === true ? { enrollment: engine.core.enrollment } : {}),
    passthrough: resolvePassthroughOverride(engine, overrides.passthroughOverride),
    ...(overrides.processRunner === undefined ? {} : { processRunner: overrides.processRunner }),
    ...(overrides.inputs === undefined ? {} : { inputs: overrides.inputs }),
    execRuns,
    leaseFiles: overrides.leaseFiles ?? testLeaseFiles,
    execEnv: overrides.execEnv ?? { PATH: "/usr/bin" },
    queue: engine,
    ...(overrides.presence === undefined ? {} : { presence: overrides.presence }),
    ...(overrides.deviceCpu === undefined ? {} : { deviceCpu: overrides.deviceCpu }),
    reaper,
    registry,
    stalls: stallOptions(engine, driver, overrides),
    ...(overrides.withoutTokens === true ? {} : { handovers, tokens }),
    version: "1.2.3",
  });
  return {
    clock,
    /** why: the config the dispatcher and the settler share, so a test that lifts disk pressure changes the threshold they both read. */
    config,
    components: wiring.components,
    dispatcher,
    doctor,
    driver,
    engine,
    eventBus,
    execRuns,
    registry,
    setMemoryPressure: (step: MemoryPressureStep) => {
      pressureStep = step;
    },
    state,
    handovers,
    tokens,
  };
}

/** why: a slim device a worker already holds, ready or shut down, as the warm pool or an earlier lease leaves one. */
export async function seedSlimDevice(
  built: Awaited<ReturnType<typeof buildDispatcher>>,
  state: "ready" | "shutdown",
) {
  const spec = {
    mode: "slim",
    model: "iPhone 17 Pro",
    osVersion: "26.5",
    physical: false,
    platform: "ios",
  } as const;
  const driverDevice = await built.driver.provision(spec);
  const driven = await built.driver.makeReady(driverDevice, { mode: "slim", purpose: "prepare" });
  // why: the seed is a slim device whatever the fake reports on its boot, so a test whose driver answers `full` still starts from slim.
  const ready = { ...driven, mode: "slim" as const };
  const registered = await built.registry.registerDevice({
    driverData: driverDevice.driverData,
    driverDeviceId: driverDevice.deviceId,
    provisionDuration: 0,
    spec,
  });
  await built.registry.transitionDevice(
    registered.id,
    "ready",
    businessEvent("device.ready", { bootDuration: 0, deviceId: registered.id }),
    readyTransitionUpdate(ready),
  );
  if (state === "ready") return registered;
  await built.driver.shutdown(driverDevice);
  await built.registry.transitionDevice(
    registered.id,
    "shutdown",
    businessEvent("device.shutdown", { deviceId: registered.id, initiator: "lease-engine" }),
  );
  return registered;
}

/** why: the answer of a request that must settle by itself once the event loop has run to rest; a hang fails here, with a message, rather than by the test's timeout. */
export async function grantedOnceSettled<T>(request: Promise<T>): Promise<T> {
  const rest = (async () => {
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    return undefined;
  })();
  const answer = await Promise.race([request, rest]);
  if (answer === undefined) throw new Error("the request did not settle");
  return answer as T;
}

export function session(overrides: Partial<DispatchSession> = {}): DispatchSession {
  return {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "tok_agent",
    role: "agent",
    ...overrides,
  };
}

export async function flushPromises(): Promise<void> {
  for (let count = 0; count < 100; count += 1) await Promise.resolve();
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

function testConfig(
  downloadsPolicy: Config["downloads"]["policy"] = "on-request",
  leaseOverrides: Partial<Config["lease"]> = {},
  execOverrides: Partial<Config["exec"]> = {},
  capacity: Config["capacity"] = {
    strategy: "resource",
    config: {
      limits: {
        android: { maxDevices: 1, maxRunning: 1 },
        ios: { maxDevices: 2, maxRunning: 2 },
        maxRunning: 3,
      },
      ramBudget: { androidBytesPerDevice: 4 * gibibyte, iosBytesPerDevice: gibibyte },
    },
  },
): Config {
  return configWithDefaults({
    capacity,
    downloads: { policy: downloadsPolicy },
    eventBuffer: { capacity: 100 },
    exec: execOverrides,
    http: { enabled: false, port: 4700 },
    idle: { deleteAfterMs: 60_000, shutdownAfterMs: 10_000 },
    lease: { defaultTtlMs: 60_000, maxTtlMs: 3_600_000, ...leaseOverrides },
    warmPool: { maxConcurrentBoots: 1 },
  });
}
