import type { BackendStartSink } from "./backend-start-sink.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventBus } from "../bus/index.js";
import { type Config } from "../core/config/index.js";
import { OwnedRootError } from "../drivers/device-root/index.js";
import { createPlatformDriver } from "../drivers/platform/index.js";
import {
  type BackendDefinition,
  type BackendModule,
  type BackendRejection,
  type DeviceDataTable,
  type Driver,
  type DriverRejection,
  type PrerequisiteCheck,
  SandboxRejectedError,
  type Platform,
} from "../driver-api/index.js";
import {
  AdbServerUnavailableError,
  createAndroidServices,
  ANDROID_PASSTHROUGH_TOOLS,
  hostAbiFor,
  SdkMissingError,
  type AndroidDriverDiagnostic,
  type AndroidDriverConfig,
  androidDeviceDataTable,
  androidDeviceDataTableOf,
  androidBackendModules,
  androidPrerequisites,
  type AndroidServices,
} from "../drivers/android/index.js";
import {
  IOS_PASSTHROUGH_TOOLS,
  type IosDriverConfig,
  type IosServices,
  type IosServicesOptions,
  type SlimmedFact,
  defaultIosDeviceRoot,
  iosBackendModules,
  iosDeviceDataTable,
  iosDeviceDataTableOf,
  iosDriverConfig,
  iosPrerequisites,
  createIosCleanupDriver,
  createIosServices,
} from "../drivers/ios/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { PublishedListReader } from "../ports/http/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Logger } from "../ports/logging/index.js";
import {
  NodeBytePipeLauncher,
  type ProcessTable,
  type ProcessSupervisor,
} from "../ports/supervision/index.js";
import { NodeSqliteOpener, type SqliteDatabase } from "../ports/storage/index.js";
import {
  NodeTcpListenerFactory,
  NodeTcpStreamConnector,
  type TcpProbe,
} from "../ports/tcp/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import { deviceIdFields, registryIdOf, type RegistryDevices } from "./driver-device-id.js";
import { logSilenceFailure, logSlimSkipped, logWindowFailure } from "./ios-driver-logging.js";

// why: `pnpm build` puts the capture programs beside the compiled daemon (scripts/build-capture.mjs),
// so a checkout that built finds them without configuration, and no config key names another program (ADR 0099 §5).
const PACKAGED_SCREEN_CAPTURE = fileURLToPath(
  new URL("../bin/simlock-screen-capture", import.meta.url),
);

// why: the build puts the simulator jail's three files here (ADR 0103); a checkout that did not build them has none, and a sandboxed worker then refuses iOS (`missing-files`).
const PACKAGED_JAIL = fileURLToPath(new URL("../jail", import.meta.url));

const PACKAGED_DEVICE_CAPTURE = fileURLToPath(
  new URL("../bin/simlock-device-capture", import.meta.url),
);

const PACKAGED_USB_CAPTURE = fileURLToPath(new URL("../bin/simlock-usb-capture", import.meta.url));

const PACKAGED_SCRCPY_SERVER = fileURLToPath(
  new URL("../vendor/scrcpy/scrcpy-server-v5.0.1", import.meta.url),
);

/** why: I15: a module of either platform, as a test hands one list for both; a module typed for its own services is one a platform's driver may receive. */
export type WorkerBackendModule = BackendModule<AndroidServices & IosServices>;

export interface DriverDiscoveryContext {
  readonly acceptAndroidLicenses?: boolean;
  readonly clock: Clock;
  /** why: the worker's `android.defaultImageTag`, which the Android driver checks against its installed images. */
  readonly androidDefaultImageTag?: string;
  readonly database: SqliteDatabase;
  readonly driversConfig: Config["drivers"];
  readonly eventBus: Pick<EventBus, "emit">;
  readonly filesystem: Filesystem;
  /**
   * why: Which platform's tooling this host has, `process.platform` in production and supplied
   * by the composition root rather than read here. Discovery's fail-closed branch -- the
   * one that must cost a platform and never the daemon -- is otherwise reachable only on a
   * Mac, and so is untestable everywhere Simlock's own CI runs.
   */
  readonly hostPlatform: NodeJS.Platform;
  readonly hostArch: string;
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly logger: Logger;
  readonly processRunner: ProcessRunner;
  /** why: the drivers' idle check reads the booted tree's CPU from it (ADR 0090). */
  readonly processTable?: ProcessTable;
  readonly processSupervisor: ProcessSupervisor;
  /** why: how the drivers read what Apple and Google publish about component sizes (ADR 0148). */
  readonly publishedLists: PublishedListReader;
  /** why: the registry is loaded before the drivers are discovered; a driver's fact names its device by the driver's own id, which the bridge and the log lines translate into the registry's. */
  readonly registry: RegistryDevices;
  readonly simlockHome: string;
  readonly tcpProbe: TcpProbe;
  readonly iosConfig?: IosDriverConfig;
  readonly slimByDefault?: boolean;
  readonly androidConfig?: AndroidDriverConfig;
  /** why: ADR 0102 §1: the ids `android.virtualDevices` lists, in routing order (`true` is `["avd"]`, `false` is none); the platform driver starts each in turn. */
  readonly androidVirtualDevices?: boolean | readonly string[];
  /** why: ADR 0102 §4: the backend ids the loaded records name, so a backend taken off the list while records name it is loaded for cleanup only (drained). */
  readonly recordedBackends?: ReadonlyMap<Platform, readonly string[]>;
  /** why: every Android backend module the build knows (`androidBackendModules`); a test adds a backend of its own to the list. */
  readonly androidBackendModules?: readonly BackendModule<AndroidServices>[];
  /** why: ADR 0131: the ids `ios.virtualDevices` lists, in routing order (`true` is the default backend, `false` is none). */
  readonly iosVirtualDevices?: boolean | readonly string[];
  /** why: every iOS backend module the build knows (`iosBackendModules`); a test adds a backend of its own to the list. */
  readonly iosBackendModules?: readonly BackendModule<IosServices>[];
  /** why: ADR 0102 §7: where a backend that starts after the daemon began is reported, for core to take its devices up again. */
  readonly backendStartSink?: BackendStartSink;
}

export interface DriverDiscovery {
  readonly drivers: readonly Driver[];
  /** why: each listed backend that did not start, once; the platform and its other backends run. */
  readonly backendRejections: readonly BackendRejection[];
  readonly prerequisiteChecks: readonly PrerequisiteCheck[];
  readonly rejections: readonly DriverRejection[];
  /** why: nuke --delete-devices reaches the seeds and simulators of a set whose driver refused to start, so the operator need not switch the setting back first (#2118). */
  readonly cleanupDrivers: readonly Driver[];
}

/** why: both tables whatever the host's platform, so a device whose driver was refused still loads. */
export function productionDeviceDataTables(
  modules?: readonly WorkerBackendModule[],
): ReadonlyMap<Platform, DeviceDataTable> {
  const of = (platform: Platform) =>
    (modules ?? []).filter((module) => module.definition.platform === platform);
  return new Map([
    [
      "android",
      modules === undefined ? androidDeviceDataTable : androidDeviceDataTableOf(of("android")),
    ],
    ["ios", modules === undefined ? iosDeviceDataTable : iosDeviceDataTableOf(of("ios"))],
  ]);
}

/**
 * why: one function picks the map -- the option, else the `SIMLOCK_DRIVERS_MODULE` module's
 * `deviceDataTables` export, else the production tables -- so the state open and `Registry.load`
 * always see the same one.
 */
export async function resolveDeviceDataTables(options: {
  readonly deviceDataTables?: ReadonlyMap<Platform, DeviceDataTable> | undefined;
  readonly backendModules?: readonly WorkerBackendModule[] | undefined;
}): Promise<ReadonlyMap<Platform, DeviceDataTable>> {
  if (options.deviceDataTables !== undefined) return options.deviceDataTables;
  const modulePath = process.env.SIMLOCK_DRIVERS_MODULE;
  if (modulePath === undefined) return productionDeviceDataTables(options.backendModules);
  const imported = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    deviceDataTables?: unknown;
  };
  if (!(imported.deviceDataTables instanceof Map)) {
    throw new Error(
      `SIMLOCK_DRIVERS_MODULE ${modulePath} does not export deviceDataTables, a Map from platform to its device-data table`,
    );
  }
  return imported.deviceDataTables as ReadonlyMap<Platform, DeviceDataTable>;
}

export async function discoverDrivers(options: DriverDiscoveryContext): Promise<DriverDiscovery> {
  const logger = options.logger.child("driver-discovery");
  const driversModule = process.env.SIMLOCK_DRIVERS_MODULE;
  if (driversModule !== undefined) {
    // why: A substituted driver set owns whatever roots it wants, so there is nothing here to
    // refuse on its behalf.
    return {
      ...(await loadDriversModule(driversModule, options, logger)),
      backendRejections: [],
      cleanupDrivers: [],
      rejections: [],
    };
  }

  const drivers: Driver[] = [];
  const rejections: DriverRejection[] = [];
  const cleanupDrivers: Driver[] = [];
  const backendRejections: BackendRejection[] = [];
  if (options.hostPlatform === "darwin") {
    const ios = await discoverIosDriver(options, logger);
    if (ios.driver !== undefined) drivers.push(ios.driver);
    if (ios.rejection !== undefined) rejections.push(ios.rejection);
    if (ios.cleanupDriver !== undefined) cleanupDrivers.push(ios.cleanupDriver);
    backendRejections.push(...(ios.backendRejections ?? []));
  }
  const android = await discoverAndroidDriver(options, logger);
  if (android.driver !== undefined) drivers.push(android.driver);
  if (android.rejection !== undefined) rejections.push(android.rejection);
  backendRejections.push(...(android.backendRejections ?? []));
  return {
    backendRejections,
    drivers,
    prerequisiteChecks: platformPrerequisiteChecks({
      env: process.env,
      filesystem: options.filesystem,
      homeDirectory: homedir(),
      hostPlatform: options.hostPlatform,
      listed: listedBackends(
        (options.androidBackendModules ?? androidBackendModules).map((module) => module.definition),
        "android",
        options.androidVirtualDevices,
      ),
      modules: options.androidBackendModules ?? androidBackendModules,
      processRunner: options.processRunner,
      section: { ...options.androidConfig },
    }),
    rejections,
    cleanupDrivers,
  };
}

function platformPrerequisiteChecks(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
  readonly listed: readonly string[];
  readonly modules: readonly BackendModule<AndroidServices>[];
  readonly section: Readonly<Record<string, unknown>>;
}): readonly PrerequisiteCheck[] {
  const checks: PrerequisiteCheck[] = [];
  if (options.hostPlatform === "darwin") {
    checks.push(iosPrerequisites({ processRunner: options.processRunner }));
  }
  checks.push(
    androidPrerequisites({
      env: options.env,
      filesystem: options.filesystem,
      homeDirectory: options.homeDirectory,
      hostPlatform: options.hostPlatform,
      listed: options.listed,
      modules: options.modules,
      processRunner: options.processRunner,
      section: options.section,
    }),
  );
  return checks;
}

/**
 * why: A refused root costs the daemon one platform, never the whole daemon: the other platform
 * may be perfectly healthy, and a daemon that will not start is a daemon that cannot tell
 * anyone why (safety rule 9). Every other failure still fails startup -- an unreadable root
 * is already an `OwnedRootError`, so what is left is a genuine bug.
 */
async function discoverIosDriver(
  options: DriverDiscoveryContext,
  logger: Logger,
): Promise<{
  readonly backendRejections?: readonly BackendRejection[];
  readonly cleanupDriver?: Driver;
  readonly driver?: Driver;
  readonly rejection?: DriverRejection;
}> {
  try {
    const ios = await createIosServices(iosOptions(options, logger));
    const modules = options.iosBackendModules ?? iosBackendModules;
    const started = await createPlatformDriver({
      clock: options.clock,
      listed: listedBackends(
        modules.map((module) => module.definition),
        "ios",
        options.iosVirtualDevices,
      ),
      logger: logger.child("ios"),
      modules,
      // why: ADR 0102 §4: a drained backend whose engine comes back finishes the cleanups it waited for, and is no event: it is not a backend the operator listed.
      onDrainedStarted: (backend) => options.backendStartSink?.start("ios", backend),
      onRejected: (payload) =>
        options.eventBus.emit("driver.backend-rejected", payload, "driver-diagnostics"),
      onStarted: (backend) => {
        options.eventBus.emit(
          "driver.backend-started",
          { backend, platform: "ios" },
          "driver-diagnostics",
        );
        options.backendStartSink?.start("ios", backend);
      },
      platform: "ios",
      recorded: options.recordedBackends?.get("ios") ?? [],
      services: ios.services,
      shared: ios.shared,
    });
    for (const { payload } of started.rejections) {
      logger.warn("Skipped iOS backend", { backend: payload.backend, reason: payload.reason });
    }
    logger.info("Discovered driver", { platform: "ios" });
    return { backendRejections: started.rejections, driver: started.driver };
  } catch (error: unknown) {
    if (error instanceof SandboxRejectedError) {
      logger.error("Skipped iOS driver: sandbox rejected", {
        reason: error.reason,
        summary: error.message,
      });
      return { rejection: sandboxRejection(error, IOS_PASSTHROUGH_TOOLS) };
    }
    if (!(error instanceof OwnedRootError)) {
      throw error;
    }

    logger.error("Skipped iOS driver: device root rejected", {
      reason: error.reason,
      root: error.path,
      summary: error.message,
    });
    const cleanupDriver = await iosCleanupDriver(options, logger, error);
    return {
      ...(cleanupDriver === undefined ? {} : { cleanupDriver }),
      rejection: rootRejection(error, IOS_PASSTHROUGH_TOOLS),
    };
  }
}

/**
 * why: #2118: a refusal over the device set (`device-set-changed`, `invalid-device-set`) can leave
 * seeds and simulators in Simlock's own set that no setting reaches while the driver is down. This
 * driver is the same one over that set alone, with the window setting off, so nuke can delete them;
 * it exists only when `cleanupDeviceSet` finds a set to clean (Simlock's own set on disk, or the sets of `default` after a switch), and it serves no lease. #2527: after a switch to `simlock` the refusal is over Xcode's set and the sources set of `default` (ADR 0128), and the driver is the `default` one, which lists only simulators this instance marked.
 */
async function iosCleanupDriver(
  options: DriverDiscoveryContext,
  logger: Logger,
  refusal: OwnedRootError,
): Promise<Driver | undefined> {
  const deviceSet = await cleanupDeviceSet(options, refusal);
  if (deviceSet === undefined) return undefined;
  try {
    return await createIosCleanupDriver(
      iosOptions(
        {
          ...options,
          driversConfig: {
            ...options.driversConfig,
            ios: cleanupDriverSection(options.driversConfig["ios"], deviceSet),
          },
          iosConfig: cleanupConfig(options.iosConfig, deviceSet),
        },
        logger,
      ),
    );
  } catch (error: unknown) {
    // why: a refusal costs one platform (safety rule 9): the sandbox check runs for this driver too,
    // and its refusal leaves no cleanup driver, never a daemon that will not start.
    if (error instanceof OwnedRootError || error instanceof SandboxRejectedError) return undefined;
    throw error;
  }
}

/** why: the set a cleanup driver is over: under `simlock`, `device-set-changed` is a refusal over what a switch left in the sets of `default` (Xcode's set and the sources set), which no set on disk of Simlock's own is needed for; otherwise Simlock's own set, only once it is on disk. */
async function cleanupDeviceSet(
  options: DriverDiscoveryContext,
  refusal: OwnedRootError,
): Promise<"default" | "simlock" | undefined> {
  if (refusal.reason !== "device-set-changed" && refusal.reason !== "invalid-device-set") {
    return undefined;
  }
  const driverConfig = options.driversConfig["ios"] ?? {};
  if (refusal.reason === "device-set-changed" && driverConfig["deviceSet"] !== "default") {
    return "default";
  }
  const root =
    typeof driverConfig["deviceRoot"] === "string"
      ? driverConfig["deviceRoot"]
      : defaultIosDeviceRoot(options.simlockHome);
  return (await options.filesystem.exists(root)) ? "simlock" : undefined;
}

/** why: the `default` driver has no owned root and no sandbox (ADR 0048 §2), and the driver refuses `deviceRoot` or `ios.sandbox` beside it; the refusal being cleaned up came from the `simlock` settings, which may hold both. */
function cleanupDriverSection(
  section: Readonly<Record<string, string | number | boolean>> | undefined,
  deviceSet: "default" | "simlock",
): Record<string, string | number | boolean> {
  const copy: Record<string, string | number | boolean> = { ...section, deviceSet };
  if (deviceSet === "default") delete copy["deviceRoot"];
  return copy;
}

function cleanupConfig(
  config: IosDriverConfig | undefined,
  deviceSet: "default" | "simlock",
): IosDriverConfig {
  const base = config ?? iosDriverConfig.defaults;
  const simulator = { ...base.simulator, headless: true };
  return deviceSet === "default"
    ? { ...base, sandbox: { ...base.sandbox, enabled: false }, simulator }
    : { ...base, simulator };
}

function iosOptions(options: DriverDiscoveryContext, logger: Logger): IosServicesOptions {
  return {
    clock: options.clock,
    coreSimulatorRoot: `${homedir()}/Library/Developer/CoreSimulator`,
    database: options.database,
    driverConfig: options.driversConfig["ios"] ?? {},
    filesystem: options.filesystem,
    idGenerator: options.idGenerator,
    instanceId: options.instanceId,
    logger: logger.child("ios"),
    jail: {
      baseEnvironment: process.env,
      directory: PACKAGED_JAIL,
      home: homedir(),
      leaseFilesRoot: join(options.simlockHome, "lease-files"),
    },
    logsRoot: `${homedir()}/Library/Logs/CoreSimulator`,
    onSilenceFailed: logSilenceFailure(logger, options.registry),
    onWindowFailed: logWindowFailure(logger, options.registry),
    onSlimmed: emitSlimDiagnostic(options.eventBus, options.registry),
    sqliteOpener: new NodeSqliteOpener(),
    screenCapture: {
      baseEnvironment: process.env,
      command: PACKAGED_SCREEN_CAPTURE,
      deviceCommand: PACKAGED_DEVICE_CAPTURE,
      launcher: new NodeBytePipeLauncher(),
      onLog: (line) => logger.debug("Screen capture", { line }),
      usbCommand: PACKAGED_USB_CAPTURE,
    },
    onSlimSkipped: logSlimSkipped(logger, options.registry),
    processRunner: options.processRunner,
    processSupervisor: options.processSupervisor,
    publishedLists: options.publishedLists,
    ...(options.processTable === undefined ? {} : { processTable: options.processTable }),
    simlockHome: options.simlockHome,
    tcpListener: new NodeTcpListenerFactory(),
    tcpProbe: options.tcpProbe,
    tcpStreamConnector: new NodeTcpStreamConnector(),
    ...(options.iosConfig === undefined ? {} : { config: options.iosConfig }),
    ...(options.slimByDefault === undefined ? {} : { slimByDefault: options.slimByDefault }),
    // why: Ambient like `homedir()` above, and read here rather than in the driver so the
    // composition root stays the only place that touches process state.
    ...(process.getuid === undefined ? {} : { uid: process.getuid() }),
    pid: process.pid,
  };
}

export function logAndroidDiagnostic(
  logger: Logger,
  diagnostic: AndroidDriverDiagnostic,
  registry: RegistryDevices,
): void {
  if (diagnostic.kind === "snapshot-cold-boot") {
    logger.warn("Android snapshot boot fell back to a cold boot", {
      ...deviceIdFields(registry, "android", diagnostic.deviceId),
      readyAfterMs: diagnostic.readyAfterMs,
    });
    return;
  }
  if (diagnostic.kind === "host-gpu-checked") {
    const { detail, emulatorVersion, output, usable } = diagnostic;
    const fields = { detail, emulatorVersion, usable, ...(output === undefined ? {} : { output }) };
    if (usable) logger.info("Android host GPU check: usable", fields);
    else logger.warn("Android host GPU check: not usable", fields);
    return;
  }
  logger.warn("Android device profile source could not be read", {
    path: diagnostic.path,
    reason: diagnostic.reason,
  });
}

/**
 * why: Android refuses for one more reason than iOS does -- it needs a private adb server as
 * well as an owned root -- and both refusals cost the platform rather than the daemon.
 * A missing SDK is not a refusal at all: this host simply has no Android tooling, which is
 * ordinary and reported by the absence of the platform.
 */
// fallow-ignore-next-line complexity -- one composition of the Android modules; each branch wires one callback.
async function discoverAndroidDriver(
  options: DriverDiscoveryContext,
  logger: Logger,
): Promise<{
  readonly driver?: Driver;
  readonly rejection?: DriverRejection;
  readonly backendRejections?: readonly BackendRejection[];
}> {
  try {
    const android = await createAndroidServices({
      acceptAndroidLicenses: options.acceptAndroidLicenses ?? false,
      clock: options.clock,
      database: options.database,
      driverConfig: options.driversConfig["android"] ?? {},
      config: options.androidConfig,
      ...(options.androidDefaultImageTag === undefined
        ? {}
        : { defaultImageTag: options.androidDefaultImageTag }),
      env: process.env,
      filesystem: options.filesystem,
      homeDirectory: homedir(),
      hostAbi: hostAbiFor(options.hostArch),
      idGenerator: options.idGenerator,
      instanceId: options.instanceId,
      logger: logger.child("android"),
      onDiagnostic: (diagnostic) => logAndroidDiagnostic(logger, diagnostic, options.registry),
      processRunner: options.processRunner,
      processTable: options.processTable,
      processSupervisor: options.processSupervisor,
      publishedLists: options.publishedLists,
      scrcpyServerPath: PACKAGED_SCRCPY_SERVER,
      simlockHome: options.simlockHome,
      tcpListener: new NodeTcpListenerFactory(),
      tcpProbe: options.tcpProbe,
      tcpStreamConnector: new NodeTcpStreamConnector(),
      // why: Ambient like `homedir()` above, and read here rather than in the driver so the
      // composition root stays the only place that touches process state.
      ...(process.getuid === undefined ? {} : { uid: process.getuid() }),
      pid: process.pid,
    });
    const started = await createPlatformDriver({
      clock: options.clock,
      listed: listedBackends(
        (options.androidBackendModules ?? androidBackendModules).map((module) => module.definition),
        "android",
        options.androidVirtualDevices,
      ),
      logger: logger.child("android"),
      modules: options.androidBackendModules ?? androidBackendModules,
      // why: ADR 0102 §4: a drained backend whose engine comes back finishes the cleanups it waited for, and is no event: it is not a backend the operator listed.
      onDrainedStarted: (backend) => options.backendStartSink?.start("android", backend),
      onRejected: (payload) =>
        options.eventBus.emit("driver.backend-rejected", payload, "driver-diagnostics"),
      onStarted: (backend) => {
        options.eventBus.emit(
          "driver.backend-started",
          { backend, platform: "android" },
          "driver-diagnostics",
        );
        options.backendStartSink?.start("android", backend);
      },
      platform: "android",
      recorded: options.recordedBackends?.get("android") ?? [],
      services: android.services,
      shared: android.shared,
    });
    for (const { payload } of started.rejections) {
      logger.warn("Skipped Android backend", { backend: payload.backend, reason: payload.reason });
    }
    logger.info("Discovered driver", { platform: "android" });
    return { backendRejections: started.rejections, driver: started.driver };
  } catch (error: unknown) {
    if (error instanceof SdkMissingError) {
      logger.warn("Skipped Android driver: SDK missing", { reason: error.message });
      return {};
    }
    if (error instanceof OwnedRootError) {
      logger.error("Skipped Android driver: device root rejected", {
        reason: error.reason,
        root: error.path,
        summary: error.message,
      });
      return { rejection: rootRejection(error, ANDROID_PASSTHROUGH_TOOLS) };
    }
    if (error instanceof AdbServerUnavailableError) {
      logger.error("Skipped Android driver: adb server unavailable", {
        port: error.port,
        reason: error.reason,
        summary: error.message,
      });
      return { rejection: adbServerRejection(error) };
    }

    throw error;
  }
}

/** why: `<platform>.virtualDevices` as the ids it lists in routing order: `true` is the platform's declared default backend (ADR 0131 §4), `false` none. */
export function listedBackends(
  definitions: readonly BackendDefinition[],
  platform: Platform,
  virtualDevices: boolean | readonly string[] = true,
): readonly string[] {
  if (typeof virtualDevices !== "boolean") return virtualDevices;
  const standing = definitions.find(
    (definition) => definition.platform === platform && definition.default === true,
  );
  return virtualDevices && standing !== undefined ? [standing.id] : [];
}

function adbServerRejection(error: AdbServerUnavailableError): DriverRejection {
  return {
    event: "driver.adb-server-rejected",
    passthroughTools: ANDROID_PASSTHROUGH_TOOLS,
    payload: { port: error.port, reason: error.reason },
    platform: "android",
    reason: error.reason,
    summary: error.message,
  };
}

/**
 * why: the tool names are passed in rather than derived from `error.platform`: which wrapper a
 * platform answers to is the driver module's business, and this file is the composition
 * root that already knows both driver classes (architecture rule 2).
 */
function rootRejection(
  error: OwnedRootError,
  passthroughTools: readonly string[],
): DriverRejection {
  return {
    event: "driver.root-rejected",
    passthroughTools,
    payload: { platform: error.platform, reason: error.reason, root: error.path },
    platform: error.platform,
    reason: error.reason,
    summary: error.message,
  };
}

/** why: the payload is the wire contract of `driver.sandbox-rejected`; `detail` is the summary `doctor` prints, bounded by the contract. */
function sandboxRejection(
  error: SandboxRejectedError,
  passthroughTools: readonly string[],
): DriverRejection {
  return {
    event: "driver.sandbox-rejected",
    passthroughTools,
    payload: { detail: error.message.slice(0, 200), platform: "ios", reason: error.reason },
    platform: error.platform,
    reason: error.reason,
    summary: error.message,
  };
}

async function loadDriversModule(
  modulePath: string,
  context: DriverDiscoveryContext,
  logger: Logger,
): Promise<Omit<DriverDiscovery, "backendRejections" | "cleanupDrivers" | "rejections">> {
  logger.info("Substituting driver discovery via SIMLOCK_DRIVERS_MODULE", {
    module: modulePath,
  });
  const moduleUrl = pathToFileURL(resolve(modulePath)).href;
  const imported = (await import(moduleUrl)) as {
    createDrivers?: (
      context: DriverDiscoveryContext,
    ) => Promise<readonly Driver[]> | readonly Driver[];
    prerequisiteChecks?: readonly PrerequisiteCheck[];
  };
  if (typeof imported.createDrivers !== "function") {
    throw new Error(
      `SIMLOCK_DRIVERS_MODULE ${modulePath} does not export a createDrivers(context) function`,
    );
  }
  const drivers = await imported.createDrivers(context);
  logger.info("Loaded drivers from SIMLOCK_DRIVERS_MODULE", {
    count: drivers.length,
    module: modulePath,
    platforms: drivers.map((driver) => driver.platform),
  });
  return { drivers, prerequisiteChecks: imported.prerequisiteChecks ?? [] };
}

// why: the iOS driver never depends on the event bus directly (architecture rule 5); this is the one place that bridges its `onSlimmed` callback to a post-commit fact. A skipped slim is not bridged: `onSlimSkipped` in `discoverDrivers` logs it instead.
export function emitSlimDiagnostic(
  eventBus: Pick<EventBus, "emit">,
  registry: RegistryDevices,
): (fact: SlimmedFact) => void {
  return (fact) => {
    // why: the driver slimmed a simulator it owns, and every simulator it boots is registered first (`DeviceProvisioner`); a fact with no record has no registry id to join the other device events by, so it is not announced.
    const deviceId = registryIdOf(registry, "ios", fact.deviceId);
    if (deviceId === undefined) return;
    eventBus.emit(
      "device.slimmed",
      {
        deviceId,
        address: fact.address,
        platform: "ios",
        categories: fact.categories,
        labelCount: fact.labelCount,
        durationMs: fact.durationMs,
        signature: fact.signature,
        unknownLabels: fact.unknownLabels,
      },
      "driver-diagnostics",
    );
  };
}
