import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Alerts, createAlerts } from "../alerts/index.js";
import { EventBus, type EventBusLogger } from "../bus/index.js";
import { fitHostFacts, fitHostLoad, type AutoUpdateStatus } from "../contract/index.js";
import { HostLoadSampler } from "../host-load/index.js";
import {
  createEventHistory,
  type EventHistoryHandle,
  HISTORY_DB_NAME,
  HISTORY_PROJECTIONS,
} from "../history/index.js";
import {
  type Config,
  type ConfigLayerOptions,
  createLiveSettings,
  type ConfigOverrides,
  type DaemonMode,
  loadConfigWithDefaults,
} from "../core/config/index.js";
import {
  type ServiceCheck,
  loadInstanceId,
  registryOwner,
  warmPoolOwner,
  baselinesOwner,
  installId,
} from "../core/index.js";
import { type DeviceDataTable, type Platform } from "../driver-api/index.js";
import {
  backendDefinitionsOf,
  componentForOf,
  driversWithDefaults,
  driverConfigEntries,
  requiredBackendOf,
} from "../driver-registry/index.js";
import { createConfigSettings, logMigrations, type Settings } from "./settings.js";
import { openStateDatabase, type StateDatabase } from "../state/index.js";
import { androidBackendModules } from "../drivers/android/index.js";
import { iosBackendModules } from "../drivers/ios/index.js";
import { indexLiveLeases } from "./live-leases.js";
import { type Auth, createAuth, handoversOwner, tokensOwner } from "../auth/index.js";
import { createHttpApp } from "../http/app.js";
import { createTokenConnections } from "../http/token-connections.js";
import { createGatewayLeaseFiles } from "./gateway-lease-files.js";
import { gatewayUplinkSession } from "./gateway-uplink-session.js";
import type { HttpDispatch } from "../http/dispatcher-session.js";
import { moduleMountDeps } from "../http/module-mount.js";
import { HttpGateway } from "../http/server.js";
import { CryptoIdGenerator, CryptoTokenSecrets, type IdGenerator } from "../ports/ids/index.js";
import { JsonLinesLogger, NodeFileLogSink, type Logger } from "../ports/logging/index.js";
import { type Clock, SystemClock } from "../ports/clock/index.js";
import { type Filesystem, NodeFilesystem } from "../ports/filesystem/index.js";
import {
  type HostInfo,
  type HostLoadProbe,
  productionHostLoadProbe,
  type HostSystem,
  PowerShellDirectoryAccessReader,
  type DirectoryAccessReader,
  NodeHostInfo,
  readPackageVersion,
  type WorkerLockHandle,
} from "../ports/host/index.js";
import {
  type IpcConnector,
  type IpcListenerFactory,
  NodeIpcTransport,
} from "../ports/link/index.js";
import {
  filterSqliteExperimentalWarning,
  NodeSqliteOpener,
  type SqliteSchemaOwner,
} from "../ports/storage/index.js";
import { NodeProcessRunner, type ProcessRunner } from "../ports/process/index.js";
import {
  onLauncherGone,
  productionServiceManager,
  serviceDefinition,
  NodeNpmCli,
  type NpmCli,
  daemonDataDirectory,
  resolveDaemonSocketPath,
  resolveSimlockHome,
} from "../ports/service/index.js";
import { NodeProcessSupervisor, type ProcessSupervisor } from "../ports/supervision/index.js";
import { NodeSystemStats, type SystemStats } from "../ports/stats/index.js";
import { FetchWebhookPoster, type WebhookPoster } from "../ports/http/index.js";
import { NodeTcpProbe, type TcpProbe } from "../ports/tcp/index.js";
import { NodeKeySetFetcher } from "../ports/keys/index.js";
import {
  createRoutingPolicy,
  StateDrainStore,
  drainedWorkersOwner,
  endedLeaseIdsOwner,
  StateEndedLeaseIds,
  FleetLeaseCoordinator,
  FleetLeaseIndex,
  REBUILD_WINDOW_MS,
  GatewayDispatcher,
  GatewayOwnerRoutedFacts,
  GatewayRelay,
  GatewayService,
  type GatewayServiceOptions,
  countedVersions,
  createFleetRollout,
  gatewayUpdateControl,
  startFleetRolloutTicks,
  historyRelayCursor,
  isGatewayOwnEventName,
  relayCursorsOwner,
  stateRelayCursors,
} from "../gateway/index.js";
import {
  createUpgradeRouter,
  WebSocketUplinkConnector,
  WebSocketUplinkListenerFactory,
} from "../ports/ws-uplink/index.js";
import { classifyError, describeLeaseRequestFailure } from "./error-code.js";
import { createModuleHost, type OptionalModuleDefinition } from "../modules/index.js";
import { optionalModules } from "../module-registry/loaders/index.js";
import { DaemonServer } from "./server.js";
import { createUpdateCoordinator } from "./update-coordinator.js";
import { autoUpdateStatusOf, localMinuteOfDay } from "./auto-update.js";
import { inWindow } from "./update-window.js";
import { startVersionCheck, type VersionCheck } from "./version-check.js";
import {
  DaemonAlreadyRunningError,
  DaemonEndpointHost,
  prepareDataDirectory,
  refuseWhenDaemonAnswers,
} from "./connection-host.js";
import { composeWorker, type WorkerOptions, processRunnerFor } from "./worker-composition.js";
import { resolveDeviceDataTables } from "./driver-discovery.js";
import {
  parseDaemonArgv,
  entryStop,
  logAlreadyRunning,
  logFatalStart,
  serviceCheckFor,
  type ServiceCheckHost,
} from "./entry-support.js";
import {
  installFor,
  type InstallParts,
  PACKAGE_ROOT,
  updateOptionsFor,
  startHistory,
  stopForRefusedHistory,
} from "./composition-support.js";
import { errorMessage } from "../shared/error-message/index.js";

export interface StartDaemonOptions extends WorkerOptions {
  readonly clock?: Clock;
  readonly configOverrides?: ConfigOverrides;
  readonly configPath?: string;
  readonly dataDirectory?: string;
  readonly deviceDataTables?: ReadonlyMap<Platform, DeviceDataTable>;
  /** why: test-only, a gateway's silence bound on a relayed file upload, so a rig reaches 408 without waiting 330 s. */
  readonly fileSilenceMs?: number;
  readonly gatewayRelay?: (relay: GatewayRelay) => void;
  /** why: test-only, hands over the gateway's uplink listener, to close one worker's socket. */
  readonly gatewayUplinks?: (uplinks: WebSocketUplinkListenerFactory) => void;
  /** why: the entry removes the credential when SIGTERM lands after it was written but before the daemon is up; called only once this daemon owns the file. */
  readonly onAdminSecretWritten?: (remove: () => Promise<void>) => void;
  /** why: the entry ends simslim's start-up calls when SIGTERM lands before the daemon is up: they are process groups of their own, which outlive an exit. */
  readonly onSimslimStarted?: (end: () => void) => void;
  /** why: test-only, replaces the registry of optional modules. */
  readonly optionalModules?: readonly OptionalModuleDefinition<unknown>[];
  readonly role?: DaemonMode;
  readonly filesystem?: Filesystem;
  readonly directoryAccess?: DirectoryAccessReader;
  readonly hostInfo?: HostInfo;
  readonly idGenerator?: IdGenerator;
  readonly ipc?: IpcConnector & IpcListenerFactory;
  readonly logger?: Logger;
  /** why: test-only, replaces the npm CLI the version check and the update coordinator run. */
  readonly npm?: NpmCli;
  readonly processRunner?: ProcessRunner;
  readonly processSupervisor?: ProcessSupervisor;
  readonly socketPath?: string;
  readonly systemStats?: SystemStats;
  readonly tcpProbe?: TcpProbe;
  readonly version?: string;
  /** why: test-only, replaces the poster a gateway's alerts send through. */
  readonly webhookPoster?: WebhookPoster;
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<DaemonServer> {
  let opened: StateDatabase | undefined;
  let check: VersionCheck | undefined;
  let workerLock: WorkerLockHandle | undefined;
  let endSimslimStart: (() => void) | undefined;
  try {
    return await composeDaemon(
      options,
      (state) => {
        opened = state;
      },
      (started) => {
        check = started;
      },
      (lock) => {
        workerLock = lock;
      },
      (end) => {
        endSimslimStart = end;
        options.onSimslimStarted?.(end);
      },
    );
  } catch (error: unknown) {
    // why: first, and here, since a start that lost the claim or threw before it had a server never reaches the worker's `dispose`.
    endSimslimStart?.();
    // why: the check's 24 h timer would keep a failed start's process alive and re-ask npm; a running daemon disposes it in `dispose`.
    check?.dispose();
    // why: a start that fails after `state.db` opened must not hold the file; a running daemon closes it in `dispose`.
    opened?.close();
    // why: a start that fails after taking the worker lock must not leave a lock that blocks the next worker; a running daemon releases it in `dispose`.
    await workerLock?.release().catch(() => undefined);
    throw error;
  }
}

// why: the schema owners each role's state.db opens, one place so a test reads the list the daemon uses.
export function stateOwners(
  role: DaemonMode,
  deviceDataTables: ReadonlyMap<Platform, DeviceDataTable>,
  backendModules: readonly {
    readonly tables?: readonly SqliteSchemaOwner[];
  }[] = [...androidBackendModules, ...iosBackendModules],
): readonly SqliteSchemaOwner[] {
  return role === "gateway"
    ? [tokensOwner, handoversOwner, drainedWorkersOwner, endedLeaseIdsOwner, relayCursorsOwner]
    : [
        registryOwner,
        warmPoolOwner,
        baselinesOwner,
        tokensOwner,
        handoversOwner,
        ...new Set(deviceDataTables.values()),
        ...backendModules.flatMap((module) => module.tables ?? []),
      ];
}

// fallow-ignore-next-line complexity -- explicit production composition necessarily wires all external ports.
async function composeDaemon(
  options: StartDaemonOptions,
  onStateOpened: (state: StateDatabase) => void,
  onVersionCheck: (check: VersionCheck) => void,
  onWorkerLock: (lock: WorkerLockHandle) => void,
  onSimslimStarted: (end: () => void) => void,
): Promise<DaemonServer> {
  const version = options.version ?? readPackageVersion();
  const role = options.role ?? "worker";
  const dataDirectory = options.dataDirectory ?? daemonDataDirectory(resolveSimlockHome(), role);
  const filesystem =
    options.filesystem ?? new NodeFilesystem({ processRunner: new NodeProcessRunner() });
  const clock = options.clock ?? new SystemClock();
  const systemStats = options.systemStats ?? new NodeSystemStats();
  const idGenerator = options.idGenerator ?? new CryptoIdGenerator();
  const ipc = options.ipc ?? new NodeIpcTransport();
  const baseProcessRunner = options.processRunner ?? new NodeProcessRunner();
  const tcpProbe = options.tcpProbe ?? new NodeTcpProbe();
  const configPath = options.configPath ?? join(dataDirectory, "config.json");
  const socketPath = options.socketPath ?? resolveDaemonSocketPath(dataDirectory);
  const dataDirectoryWarning = await prepareDataDirectory(filesystem, dataDirectory, {
    platform: process.platform,
    directoryAccess:
      options.directoryAccess ?? new PowerShellDirectoryAccessReader(baseProcessRunner),
  });
  const configWarnings: string[] = [];
  const moduleDefinitions = options.optionalModules ?? optionalModules;
  // why: kept whole, so a later read of the file (`settings.get`) loads it as this start did (ADR 0099).
  const layerOptions: ConfigLayerOptions = {
    modules: moduleDefinitions.map(({ config: moduleConfig, enabledByDefault, name }) => ({
      name,
      ...moduleConfig,
      ...(enabledByDefault === undefined ? {} : { enabledByDefault }),
    })),
    backends: backendDefinitionsOf(options.backendModules),
    driverSections: driverConfigEntries,
    hostPlatform: options.hostPlatform ?? process.platform,
    ...(options.configOverrides === undefined ? {} : { overrides: options.configOverrides }),
    role,
    systemStats,
  };
  const {
    config: loadedConfig,
    defaulted,
    renamed: renamedSettings,
    dropped: droppedSettings,
  } = await loadConfigWithDefaults({
    ...layerOptions,
    configPath,
    filesystem,
    warn: (message) => configWarnings.push(message),
  });
  // why: ADR 0099 §3: everything below reads `idle` and `diskPressure` through these objects, so a saved live key reaches it with no restart.
  const live = createLiveSettings(loadedConfig);
  const config: Config = { ...loadedConfig, idle: live.idle, diskPressure: live.diskPressure };
  const logger =
    options.logger ??
    new JsonLinesLogger({
      clock,
      level: config.log.level,
      sink: new NodeFileLogSink({
        maxBytes: config.log.rotateBytes,
        path: join(dataDirectory, "daemon.log"),
      }),
    });
  // why: the logger needs the config's log level, so what the config load found to warn about is told once the logger exists.
  logMigrations(logger, { renamed: renamedSettings, dropped: droppedSettings });
  for (const message of configWarnings) logger.warn(message);
  if (dataDirectoryWarning !== undefined) logger.warn(dataDirectoryWarning);
  const processRunner = processRunnerFor(config.log.level, baseProcessRunner, logger, clock);
  const processSupervisor =
    options.processSupervisor ??
    new NodeProcessSupervisor({ platform: process.platform, processRunner });
  // why: ADR 0008 §6: the machine is read once, here. Bounded and never throwing, so a slow or
  // missing `sw_vers` or `sysctl` costs a fallback value, not the daemon.
  const hostInfo =
    options.hostInfo ??
    new NodeHostInfo({ arch: process.arch, platform: process.platform, processRunner });
  const hostSystem = await hostInfo.read();
  const install = await installFor(
    filesystem,
    hostInfo,
    options.updater?.packageRoot ?? PACKAGE_ROOT,
  );
  const eventBus = new EventBus(
    clock,
    config.eventBuffer.capacity,
    eventBusLogger(logger),
    idGenerator,
  );
  const settings = createConfigSettings({
    configPath,
    dataDirectory,
    eventBus,
    filesystem,
    layerOptions,
    live,
    logger,
    role,
    version,
    running: { ...config, drivers: driversWithDefaults(config.drivers, dataDirectory) },
  });
  const eventHistory = openEventHistory({
    clock,
    config,
    dataDirectory,
    eventBus,
    logger,
  });
  const deviceDataTables = await resolveDeviceDataTables(options);
  await refuseWhenDaemonAnswers({ connector: ipc, endpoint: socketPath });
  const state = await openStateDatabase({
    dataDirectory,
    // why: node:sqlite writes the real disk, so the state never goes through a daemon's injected filesystem
    filesystem: new NodeFilesystem(),
    logger: logger.child("state"),
    oldFiles: role === "gateway" ? ["tokens.json", "workers.json"] : ["state.json", "tokens.json"],
    owners: stateOwners(
      role,
      deviceDataTables,
      options.backendModules ?? [...androidBackendModules, ...iosBackendModules],
    ),
    sqlite: new NodeSqliteOpener(),
    upgradeStep: role === "gateway" ? GATEWAY_UPGRADE_STEP : WORKER_UPGRADE_STEP,
  });
  onStateOpened(state);
  // why: both modes check the same credentials, so the checks are built once, before the mode branch.
  const created = createAuth({
    clock,
    config: config.http,
    database: state.database,
    dataDirectory,
    filesystem,
    idGenerator,
    keySetFetcher: new NodeKeySetFetcher(),
    logger: logger.child("auth"),
    secrets: new CryptoTokenSecrets(),
  });
  const auth = { ...created, adminSecret: reportingAdminSecret(created.adminSecret, options) };
  const npm =
    options.npm ?? new NodeNpmCli({ runner: baseProcessRunner, filesystem, dataDirectory });
  // why: a gateway's daily check reads the workers it counts, and its registry is built after the check starts; the holder is filled once it exists, and no worker has dialled in before that.
  const counted: CountedWorkers = { versions: () => [] };
  const versionCheck = startVersionCheck({
    npm,
    clock,
    logger: logger.child("version-check"),
    enabled: config.update.check,
    ...(config.update.auto !== "off"
      ? {
          auto: {
            policy: config.update.auto,
            minAgeMs: config.update.minAgeMs,
            running: version,
            ...(role === "gateway" ? { counted: () => counted.versions() } : {}),
          },
        }
      : {}),
  });
  onVersionCheck(versionCheck);
  let historyOutcome: Promise<void> = Promise.resolve();
  const historyStarted = (outcome: Promise<void>): void => {
    historyOutcome = outcome;
  };
  let daemon: DaemonServer;
  if (role === "gateway") {
    daemon = await startGatewayDaemon({
      auth,
      ...(options.backendModules === undefined ? {} : { backendModules: options.backendModules }),
      clock,
      config,
      counted,
      dataDirectory,
      eventBus,
      eventHistory,
      filesystem,
      historyStarted,
      ...(options.gatewayRelay === undefined ? {} : { gatewayRelay: options.gatewayRelay }),
      ...(options.fileSilenceMs === undefined ? {} : { fileSilenceMs: options.fileSilenceMs }),
      ...(options.gatewayUplinks === undefined ? {} : { gatewayUplinks: options.gatewayUplinks }),
      hostSystem,
      install,
      ...(options.hostLoadProbe === undefined ? {} : { hostLoadProbe: options.hostLoadProbe }),
      idGenerator,
      ipc,
      logger,
      npm,
      optionalModules: moduleDefinitions,
      processRunner,
      processSupervisor,
      releaseCheck: options.releaseCheck,
      settings,
      socketPath,
      state,
      ...(options.updater === undefined ? {} : { updater: options.updater }),
      version: version,
      versionCheck,
      ...(options.webhookPoster === undefined ? {} : { webhookPoster: options.webhookPoster }),
    });
  } else {
    daemon = await composeWorker(
      {
        auth,
        clock,
        config,
        dataDirectory,
        defaulted,
        deviceDataTables,
        eventBus,
        eventHistory,
        filesystem,
        historyStarted,
        hostSystem,
        install,
        idGenerator,
        ipc,
        logger,
        moduleDefinitions,
        npm,
        processRunner,
        processSupervisor,
        role,
        settings,
        socketPath,
        state,
        systemStats,
        tcpProbe,
        upgradeRouter: createUpgradeRouter,
        uplinkConnector: () => new WebSocketUplinkConnector(),
        version,
        versionCheck,
      },
      options,
      onWorkerLock,
      onSimslimStarted,
    );
  }
  // why: ADR 0132 §4: the file is rewritten once the daemon runs, so the call waits for the history and does not hold the start up.
  void migrateOnceRunning(daemon, historyOutcome, settings, logger);
  return daemon;
}

/** why: `startDaemon` resolves for a daemon that is already stopping (a stop sent during the startup read, a refused history), and a start that fails must leave the user's file as it was, so the rewrite looks at `stopping` after the history has answered. */
async function migrateOnceRunning(
  daemon: DaemonServer,
  historyOutcome: Promise<void>,
  settings: Settings,
  logger: Logger,
): Promise<void> {
  await historyOutcome;
  if (daemon.stopping) return;
  await settings.migrate().catch((error: unknown) => {
    logger.warn(`config.json was not rewritten: ${errorMessage(error)}`);
  });
}

interface GatewayDaemonOptions {
  readonly auth: Auth;
  /** why: I13/I15: a build that registers its own backends (a test) has their definitions give the gateway's component ids. */
  readonly backendModules?: StartDaemonOptions["backendModules"];
  readonly clock: Clock;
  readonly config: Config;
  readonly dataDirectory: string;
  readonly eventBus: EventBus;
  /** why: test-only, see `StartDaemonOptions.fileSilenceMs`. */
  readonly fileSilenceMs?: number;
  readonly eventHistory: EventHistoryHandle;
  readonly filesystem: Filesystem;
  /** why: told the history's start once the socket is claimed, so `startDaemon` can wait on it before it rewrites `config.json`. */
  readonly historyStarted: (outcome: Promise<void>) => void;
  readonly gatewayRelay?: (relay: GatewayRelay) => void;
  readonly gatewayUplinks?: (uplinks: WebSocketUplinkListenerFactory) => void;
  readonly hostSystem: HostSystem;
  readonly install: InstallParts;
  readonly hostLoadProbe?: HostLoadProbe | null;
  readonly idGenerator: IdGenerator;
  readonly ipc: IpcConnector & IpcListenerFactory;
  readonly logger: Logger;
  readonly npm: NpmCli;
  readonly releaseCheck: StartDaemonOptions["releaseCheck"];
  readonly optionalModules: readonly OptionalModuleDefinition<unknown>[];
  /** why: runs the gateway's admission command (ADR 0074 §1). */
  readonly processRunner: ProcessRunner;
  readonly processSupervisor: ProcessSupervisor;
  readonly settings: Settings;
  readonly socketPath: string;
  readonly state: StateDatabase;
  readonly updater?: StartDaemonOptions["updater"];
  readonly version: string;
  readonly versionCheck: VersionCheck;
  readonly webhookPoster?: WebhookPoster;
  readonly counted: CountedWorkers;
}

interface CountedWorkers {
  versions: () => readonly string[];
}

// fallow-ignore-next-line complexity -- explicit production composition, exactly like `startDaemon`'s worker half.
async function startGatewayDaemon(options: GatewayDaemonOptions): Promise<DaemonServer> {
  const {
    auth,
    clock,
    config,
    counted,
    dataDirectory,
    eventBus,
    eventHistory,
    filesystem,
    idGenerator,
    logger,
    state,
  } = options;
  const instanceId = await loadInstanceId({
    filesystem,
    idGenerator,
    path: join(dataDirectory, "instance.json"),
  });
  const gatewayRequesterPrefix = `gw:${instanceId}:`;
  const leaseIndex = new FleetLeaseIndex(gatewayRequesterPrefix, logger.child("lease-index"));
  const liveLeases = indexLiveLeases(leaseIndex, clock, clock.now(), REBUILD_WINDOW_MS);
  await auth.bindLiveLeases(liveLeases);
  // why: `src/gateway` cannot see `core`'s `Config` (ADR 0005 §33), so the two lists of policy names
  // are separate declarations. This call is where they meet: a name `loadConfig` accepts that
  // the gateway's registry lacks fails `pnpm typecheck` here, not a daemon start.
  const routing = createRoutingPolicy(config.gateway.routing);

  const uplinks = new WebSocketUplinkListenerFactory();
  options.gatewayUplinks?.(uplinks);
  const gatewayService = new GatewayService({
    // why: ADR 0005 §4/§25: only a `worker`-role token pinned to the claimed worker id opens an
    // uplink. The accepted case names the token's own id, so `token.revoke` can later find and
    // close every uplink it authorized (`GatewayService#closeLinksForToken`, wired below).
    authenticate: (credential, workerId) => auth.authenticateUplink(credential, workerId),
    clock,
    drainStore: new StateDrainStore({ database: state.database, logger: logger.child("gateway") }),
    eventBus,
    leaseMaxTtlMs: config.lease.maxTtlMs,
    logger: logger.child("gateway"),
    principal: `gw:${instanceId}`,
    relayCursors: stateRelayCursors({
      database: state.database,
      fallback: historyRelayCursor(eventHistory),
      historyWriting: () => eventHistory.status().writing,
      logger: logger.child("gateway"),
    }),
    retentionMs: config.gateway.disconnectedRetentionMs,
    uplinkSession: gatewayUplinkSession,
    uplinks,
  } satisfies GatewayServiceOptions);

  const fleetCoordinator = new FleetLeaseCoordinator({
    ...(config.gateway.admission.command === undefined
      ? {}
      : {
          admission: {
            command: config.gateway.admission.command,
            runner: options.processRunner,
            timeoutMs: config.gateway.admission.timeoutMs,
          },
        }),
    clock,
    componentFor: componentForOf(options.backendModules),
    requiredBackendFor: requiredBackendOf(options.backendModules),
    directory: gatewayService,
    downloads: config.gateway.downloads,
    endedLeaseIds: new StateEndedLeaseIds({
      clock,
      database: state.database,
      logger: logger.child("gateway"),
      retentionMs: config.lease.endedIdRetentionMs,
    }),
    eventBus,
    execTimeoutMs: config.gateway.execTimeoutMs,
    idGenerator,
    leaseIndex,
    leaseRequestTimeoutMs: config.gateway.leaseRequestTimeoutMs,
    describeFailure: describeLeaseRequestFailure,
    leaseRequestLimits: {
      maxRecords: config.lease.maxRequestRecords,
      retentionMs: config.lease.requestRetentionMs,
    },
    logger: logger.child("gateway"),
    maxPerRequester: config.lease.maxPerRequester,
    routing,
    views: gatewayService.workers,
  });
  const gatewayOwnerRoutedFacts = new GatewayOwnerRoutedFacts(eventBus, leaseIndex);
  const gatewayRelay = new GatewayRelay({
    clock,
    directory: gatewayService,
    uplinkSession: gatewayUplinkSession,
    ...(config.http.proxyAuth === undefined
      ? {}
      : { proxyAuthHeader: config.http.proxyAuth.header }),
  });
  // why: a test reaches the gateway's relay through this callback.
  options.gatewayRelay?.(gatewayRelay);
  const moduleHost = await createModuleHost({
    config,
    definitions: options.optionalModules,
    logger,
    parts: {
      cancelPending: (requesterId) => fleetCoordinator.cancelPending(requesterId),
      clock,
      grantedDevices: () => gatewayService.workers.grantedDevices(),
      instanceId,
      leases: leaseIndex,
      relay: (workerId, call) => gatewayRelay.relay(workerId, call),
      relayTwoWay: (workerId, call) => gatewayRelay.relayTwoWay(workerId, call),
      requesterPrefix: gatewayRequesterPrefix,
      startedAt: clock.now(),
      worker: (id) => gatewayService.workers.view(id),
      workers: () => gatewayService.workers.views(),
    },
    role: "gateway",
  });

  let stopHttpGateway: (() => Promise<void>) | undefined;
  let resolveHttpStarted: (() => void) | undefined;
  let rejectHttpStarted: ((error: unknown) => void) | undefined;
  let socketClaimed = false;
  const httpStarted = new Promise<void>((resolveStarted, rejectStarted) => {
    resolveHttpStarted = resolveStarted;
    rejectHttpStarted = rejectStarted;
  });

  const hostLoadProbe =
    options.hostLoadProbe === undefined
      ? productionHostLoadProbe({
          dataDirectory,
          platform: process.platform,
          processRunner: options.processRunner,
        })
      : options.hostLoadProbe;
  const hostLoad =
    hostLoadProbe === null
      ? undefined
      : new HostLoadSampler({ clock, logger: logger.child("host-load"), probe: hostLoadProbe });

  let alerts: Alerts | undefined;

  // why: a gateway holds no leases of its own (ADR 0042 §6), so its update never waits for one; only the fleet rollout holds an automatic update back (`fleet-rollout.ts` skips) and refuses queuing while the gateway's own update runs (ADR 0125).
  const update = createUpdateCoordinator({
    ...updateOptionsFor({
      clock,
      dataDirectory,
      eventBus,
      filesystem,
      ipc: options.ipc,
      logger: logger.child("update"),
      npm: options.npm,
      processSupervisor: options.processSupervisor,
      releaseCheck: options.releaseCheck,
      role: "gateway",
      settings: options.settings,
      verify: config.update.verify,
      version: options.version,
      versionCheck: options.versionCheck,
    }),
    ...options.updater,
    leasing: {
      holdForUpdate: async () => {},
      holdForUpdateIfIdle: async () => false,
      releaseUpdateHold: async () => {},
    },
    registry: { snapshot: { leases: [] } },
  });
  // why: ADR 0125 §10: the worker on the gateway's install is updated with the gateway, so no release is picked for it.
  const gatewayInstall = installId(options.install.hostName, options.install.packageRoot);
  const tokenConnections = createTokenConnections();
  counted.versions = () => countedVersions(gatewayService.workers.views(), gatewayInstall);
  // why: set when the stop begins, so an automatic attempt still resolving its install launches no updater into it.
  let stopping = false;
  const rollout =
    config.update.auto === "off"
      ? undefined
      : createFleetRollout({
          clock,
          coordinator: fleetCoordinator,
          directory: gatewayService,
          eventBus,
          file: update.autoFile(),
          install: installId(options.install.hostName, options.install.packageRoot),
          localMinuteOfDay,
          maxUnavailable: config.update.maxUnavailable,
          startedAt: clock.now(),
          step: () => options.versionCheck.pick(),
          update: {
            ready: () => update.automaticReady(),
            requireInstall: (to, requireOptions) => update.requireInstall(to, requireOptions),
            newerOnDisk: (to) => update.newerOnDisk(to),
            start: (to, startOptions) =>
              update.startAutomatic(
                to,
                () =>
                  !stopping &&
                  update.autoState().paused !== true &&
                  (startOptions?.canStart?.() ?? true),
                startOptions,
              ),
          },
          version: options.version,
          window: () => config.update.window,
          inWindow,
          workers: gatewayService.workers,
        });
  let rolloutTicks: { dispose(): void } | undefined;
  const gatewayAutoUpdate = (): AutoUpdateStatus => {
    const stored = update.autoState();
    // why: S1's own copy is the one source of a halt and a pause, with `update.auto` off as with a rollout running, and shows them from the first call after a start.
    return autoUpdateStatusOf(
      config,
      rollout?.status().lastSkip ?? null,
      stored.lastUpdate ?? null,
      {
        halted: stored.halted ?? null,
        paused: stored.paused === true,
      },
    );
  };
  const gatewayDispatcher = new GatewayDispatcher({
    awaitReady: () => Promise.resolve(),
    clock,
    errorCode: classifyError,
    closeUplinksForToken: (tokenId) => gatewayService.closeLinksForToken(tokenId),
    closeConnectionsForToken: (tokenId) => tokenConnections.closeForToken(tokenId),
    config,
    coordinator: fleetCoordinator,
    directory: gatewayService,
    eventBus,
    eventHistory,
    health: () => daemon.health,
    version: options.version,
    host: fitHostFacts({
      ...options.hostSystem,
      install: installId(options.install.hostName, options.install.packageRoot),
      tools: [],
    }),
    ...(hostLoad === undefined ? {} : { load: () => fitHostLoad(hostLoad.current()) }),
    leaseIndex,
    latestVersion: () => options.versionCheck.latest(),
    logger: logger.child("gateway"),
    update,
    autoUpdate: gatewayAutoUpdate,
    updateControl: gatewayUpdateControl({
      autoUpdate: gatewayAutoUpdate,
      file: update.autoFile(),
      rollout,
    }),
    settings: options.settings,
    // why: `alerts` is built after this dispatcher but before start(), and only with destinations; without any, the option stays out.
    ...(config.gateway.alerts.destinations.length === 0
      ? {}
      : { testDestination: (destination: string) => (alerts as Alerts).test(destination) }),
    tokens: auth.tokens,
    handovers: auth.handovers,
    liveLeases,
    workers: gatewayService.workers,
    historyPath: join(dataDirectory, HISTORY_DB_NAME),
  });

  const daemon = new DaemonServer({
    adminSecret: auth.adminSecret,
    clock,
    config,
    defaultRequesterId: process.env.SIMLOCK_AGENT_ID ?? String(process.pid),
    ...(hostLoad === undefined ? {} : { hostLoad }),
    dispatcher: gatewayDispatcher,
    update,
    eventBus,
    host: new DaemonEndpointHost({
      connector: options.ipc,
      endpoint: options.socketPath,
      filesystem,
      listenerFactory: options.ipc,
      logger: logger.child("connection-host"),
    }),
    leaseSnapshot: () =>
      leaseIndex.all().map((entry) => ({
        id: entry.gatewayLeaseId,
        ownerId: entry.ownerId,
        ...(entry.runId === undefined ? {} : { runId: entry.runId }),
      })),
    logger: logger.child("server"),
    ownerRoutedFacts: gatewayOwnerRoutedFacts,
    resolveRole: { resolve: (hello) => auth.resolveHelloRole(hello) },
    version: options.version,
    // why: A gateway's "convergence" is starting to accept uplinks and arming the refresh tick.
    // Running it here rather than before `start()` keeps one lifecycle: a listener that cannot
    // start fails the daemon start, and `status.get` answers throughout (a fleet with no views
    // yet is a true answer, not an unready one). A worker that dials in the window before this
    // resolves is refused and redials on its own backoff.
    converge: async () => {
      await gatewayService.start();
      fleetCoordinator.start();
      // why: the gateway is not up while its HTTP listener may still fail to bind; the stop reason names that, not convergence.
      await httpStarted.catch((error: unknown) => {
        void daemon.stop("http-start-failed").catch(() => undefined);
        throw error;
      });
    },
    // why: the rollout stops ticking and an attempt still resolving its install launches nothing, from the moment a stop is asked for.
    beginStop: () => {
      stopping = true;
      rollout?.stop();
      rolloutTicks?.dispose();
    },
    dispose: async () => {
      rolloutTicks?.dispose();
      options.versionCheck.dispose();
      gatewayDispatcher.dispose();
      fleetCoordinator.dispose();
      gatewayOwnerRoutedFacts.dispose();
      await gatewayService.stop();
      await eventHistory.stop();
      state.close();
    },
    stopAuxiliary: async () => {
      // why: before the HTTP gateway closes the worker uplinks, so this gateway's own stop sends no worker.disconnected (ADR 0035 §4).
      alerts?.stop();
      await moduleHost.beforeDrain();
      await httpStarted.catch(() => undefined);
      await stopHttpGateway?.();
    },
    onSocketClaimed: () => {
      socketClaimed = true;
      options.historyStarted(
        startHistory(
          eventHistory,
          logger,
          stopForRefusedHistory({ stop: (reason) => daemon.stop(reason) }),
        ),
      );
      void startHttpFrontend().then(
        () => resolveHttpStarted?.(),
        (error: unknown) => {
          logger.error("HTTP frontend failed to start", { message: errorMessage(error) });
          rejectHttpStarted?.(error);
        },
      );
    },
  });

  async function startHttpFrontend(): Promise<void> {
    const httpLogger = logger.child("http");
    // why: looked up at each call, so a wrapper placed on the daemon's dispatch sits between the front and leasing.
    const dispatch: HttpDispatch = (operation, input, session) =>
      daemon.dispatch(operation, input, session);
    const app = createHttpApp({
      acceptSession: (connection, session) => daemon.acceptSession(connection, session),
      classifyError,
      clock,
      dispatch,
      eventBus,
      idGenerator,
      leaseFiles: createGatewayLeaseFiles({
        relay: (workerId, call) => gatewayRelay.relay(workerId, call),
        requesterPrefix: gatewayRequesterPrefix,
        ...(options.fileSilenceMs === undefined ? {} : { silenceMs: options.fileSilenceMs }),
      }),
      leaseRequests: fleetCoordinator.requests,
      logger: httpLogger,
      leaseRoutes: [...moduleHost.leaseRoutes()],
      mounts: [...moduleHost.mounts(moduleMountDeps(dispatch, classifyError))],
      ownerRoutedFacts: daemon.ownerRoutedFacts,
      registry: {
        get snapshot() {
          return { devices: gatewayService.workers.grantedDevices() };
        },
      },
      answerDownloadsEarly: false,
      auth,
      tokenConnections,
    });
    const gateway = new HttpGateway(app, {
      clock,
      host: config.http.host,
      logger: httpLogger,
      // why: ADR 0005 §4: the uplink upgrades on this same listener, so the fleet has one inbound
      // port. The factory only needs the server's `upgrade` event, which is all it is given.
      onServerCreated: (server) =>
        createUpgradeRouter({
          clock,
          leaseSocket: (request) => app.leaseSocket(request),
          session: (request) => app.session(request),
          uplinks,
        }).attach(server),
      port: config.http.port,
    });
    await gateway.start();
    stopHttpGateway = async () => {
      await gateway.stop();
      app.dispose();
    };
  }

  // why: built before start(), whose converge opens the uplink listener, so no worker joins before alerts subscribes.
  if (config.gateway.alerts.destinations.length > 0) {
    alerts = createAlerts({
      clock,
      destinations: config.gateway.alerts.destinations,
      eventBus,
      idGenerator,
      logger: logger.child("alerts"),
      poster: options.webhookPoster ?? new FetchWebhookPoster(),
      isRelayedName: (name) => !isGatewayOwnEventName(name),
      version: options.version,
      workerLabel: (workerId) => gatewayService.workers.view(workerId)?.label,
    });
  }

  const daemonStarted = daemon.start().finally(() => {
    if (!socketClaimed) resolveHttpStarted?.();
  });
  const [daemonResult, httpResult] = await Promise.allSettled([daemonStarted, httpStarted]);
  if (httpResult.status === "rejected" && daemonResult.status === "fulfilled") {
    // why: The gateway itself came up but its HTTP listener never bound -- which for a gateway means
    // no agent can reach it and no worker can join it. Tear it down, after the start is a
    // settled fact so `daemon.stopping` cannot precede `daemon.started`.
    await daemon.stop("http-start-failed").catch(() => undefined);
  }
  if (daemonResult.status === "rejected") {
    // why: as for a worker: `stopAuxiliary` waits for `httpStarted`, which only the start's settling releases here.
    await daemon.stop().catch(() => undefined);
    throw daemonResult.reason;
  }
  if (httpResult.status === "rejected") throw httpResult.reason;
  // why: the rollout reads S1 only after the daemon read it at its start, so its first tick sees a failed update the previous run left.
  // why: a stop that began during converge has already run `beginStop`, which found nothing to dispose, so nothing is armed into it.
  if (rollout !== undefined && !stopping) {
    rolloutTicks = startFleetRolloutTicks({
      clock,
      eventBus,
      logger: logger.child("fleet-rollout"),
      rollout,
      workers: gatewayService.workers,
    });
  }
  return daemon;
}

const WORKER_UPGRADE_STEP =
  "with the older Simlock, release every lease and run `simlock nuke --delete-devices`; then remove <path> and start again.";

const GATEWAY_UPGRADE_STEP =
  "remove <path> and start again; then create each worker's join token again with `simlock --gateway token create --role worker`, set it as that worker's `gateway.token`, and drain workers again.";

function openEventHistory(options: {
  readonly clock: Clock;
  readonly config: Config;
  readonly dataDirectory: string;
  readonly eventBus: EventBus;
  readonly logger: Logger;
}): EventHistoryHandle {
  const { maxBytes, retention } = options.config.eventLog;
  return createEventHistory({
    bus: options.eventBus,
    clock: options.clock,
    config: { maxBytes, retention },
    dataDirectory: options.dataDirectory,
    // why: node:sqlite writes the real disk, so the history never goes through a daemon's injected filesystem
    filesystem: new NodeFilesystem(),
    logger: options.logger.child("events"),
    projectionOptions: {
      fleet: options.config.mode === "gateway",
      metricsRetentionMs: options.config.metrics.retention,
    },
    projections: Object.values(HISTORY_PROJECTIONS),
    sqlite: new NodeSqliteOpener(),
    ...rebuildHold(process.env.SIMLOCK_TEST_HOLD_HISTORY_REBUILD, options.clock),
  });
}

// why: an e2e test sets this to a path; the history rebuild waits until a file exists there, so the test decides when the race it checks ends.
function rebuildHold(
  path: string | undefined,
  clock: Clock,
): { beforeRebuild?: (isStopped: () => boolean) => Promise<void> } {
  if (path === undefined || path === "") return {};
  const filesystem = new NodeFilesystem();
  return {
    beforeRebuild: async (isStopped) => {
      while (!isStopped() && !(await filesystem.exists(path))) {
        await new Promise<void>((next) => clock.setTimer(50, next));
      }
    },
  };
}

export function eventBusLogger(logger: Logger): EventBusLogger {
  const bus = logger.child("bus");
  return {
    error(message, { error, envelope }) {
      bus.error(message, {
        event: envelope.event,
        seq: envelope.seq,
        message: errorMessage(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    },
  };
}

function currentServiceCheckHost(): ServiceCheckHost {
  return {
    manager: productionServiceManager(process.platform, {
      runner: new NodeProcessRunner(),
      filesystem: new NodeFilesystem(),
      uid: process.getuid?.() ?? 0,
      clock: new SystemClock(),
    }),
    root: resolveSimlockHome(),
    home: homedir(),
    nodePath: process.execPath,
    mainPath: fileURLToPath(import.meta.url),
    env: process.env,
  };
}

export function productionServiceCheck(
  role: DaemonMode,
  host: ServiceCheckHost = currentServiceCheckHost(),
): { readonly serviceCheck?: ServiceCheck } {
  return serviceCheckFor(role, host.manager, () =>
    serviceDefinition({
      ...(host.manager === undefined ? {} : { manager: host.manager.manager }),
      role,
      root: host.root,
      dataDirectory: daemonDataDirectory(host.root, role),
      home: host.home,
      nodePath: host.nodePath,
      mainPath: host.mainPath,
      env: host.env,
    }),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  filterSqliteExperimentalWarning();
  const argv = process.argv.slice(2);
  const role = parseDaemonArgv(argv);
  if (role === undefined) {
    logFatalStart(undefined, "Unknown daemon arguments", { argv });
  } else {
    const entry = entryStop(() => process.exit(0));
    process.on("SIGTERM", entry.stop);
    // why: before the start, which runs programs that must not get the launcher's variable.
    onLauncherGone(process.env, entry.stop);
    void startDaemon({
      role,
      ...productionServiceCheck(role),
      ...entry.hooks,
    })
      .then(entry.started)
      .catch((error: unknown) => {
        if (error instanceof DaemonAlreadyRunningError) {
          logAlreadyRunning(role, error);
        } else {
          logFatalStart(role, errorMessage(error), {
            stack: error instanceof Error ? error.stack : undefined,
          });
        }
        // why: a start that lost the claim leaves its drivers to the live daemon, so a child one of them spawned (Simlock's adb server) can still hold this process open with nothing to serve; the line above is written synchronously.
        process.exit();
      });
  }
}

/** why: hands the entry a way to remove the credential only after this daemon wrote it, so a start that lost the race never removes the winner's file. */
function reportingAdminSecret(
  secret: Auth["adminSecret"],
  options: StartDaemonOptions,
): Auth["adminSecret"] {
  return {
    persist: async () => {
      await secret.persist();
      options.onAdminSecretWritten?.(() => secret.remove());
    },
    remove: () => secret.remove(),
  };
}
