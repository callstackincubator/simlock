import { join } from "node:path";

import {
  ensureOwnedRoot,
  type EnsureOwnedRootOptions,
  OwnedRootError,
} from "../device-root/index.js";
import {
  type LegacyDevice,
  type DriverAdvisory,
  type ComponentInstallProgress,
  type ComponentFootprint,
  type ComponentInstallResult,
  type ComponentReceipt,
  type ComponentRemoval,
  type ExactDeviceRequest,
  type Driver,
  type DriverCatalogEntry,
  type DriverComponent,
  type DriverDevice,
  type DriverSource,
  DriverCrashError,
  type DriverEstimate,
  type DriverReality,
  type PhysicalInspection,
  isPhysicalDriverDevice,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type EnrolledPhysical,
  type PresentPhysical,
  type DriverToolVersion,
  type InstalledComponent,
  type PassthroughCommand,
  type PassthroughContext,
  type ReclaimResult,
  removeListedComponent,
  type DeviceSpec,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { type AppFiles } from "../../driver-api/io/app-files/index.js";
import { type DeviceInputFactory } from "../../driver-api/io/input/index.js";
import { type ScreenCapture } from "../../driver-api/io/screen/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type {
  ProcessEntry,
  ProcessSupervisor,
  ProcessTable,
} from "../../ports/supervision/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../ports/tcp/index.js";
import { createAndroidAppFiles } from "./app-files.js";
import { createAndroidDeviceTcp, type AndroidDeviceTcp } from "./device-tcp.js";
import {
  COLD_BOOT_ESTIMATE_MS,
  DEFAULT_EMULATOR_LAUNCH,
  Emulator,
  WIFI_PER_EMULATOR_FLAGS,
  type SnapshotColdBootDiagnostic,
} from "./emulator.js";
import { isAndroidDriverData } from "./data.js";
import { emulatorRootOnPort } from "./emulator-pids.js";
import { HostGpu, type HostGpuCheckedDiagnostic } from "./host-gpu.js";
import { AndroidHostGpuTable } from "./source-data.js";
import {
  type AndroidDriverConfig,
  DEFAULT_ADB_SERVER_PORT,
  defaultAndroidDeviceRoot,
  dnsServerList,
} from "./definition.js";
import { ADB_DEVICES_TIMEOUT_MS, AVDMANAGER_TIMEOUT_MS, AdbTools } from "./adb-tools.js";
import { ANDROID_DEFAULT_MODELS, Catalog } from "./catalog.js";
import { AdbServerSupervisor, AdbServerUnavailableError } from "./adb-server.js";
import { ConsolePorts, portAllocatorFor } from "./console-ports.js";
import { AvdConfig } from "./avd-config.js";
import { DeviceTable } from "./device-table.js";
import { Ownership } from "./ownership.js";
import { ANDROID_PASSTHROUGH_TOOLS, PassthroughRules } from "./passthrough-rules.js";
import { AndroidPhysicalHandler, PHYSICAL_RECLAIM_ESTIMATE_MS } from "./physical-handler.js";
import {
  type DeviceProfileSource,
  type DeviceProfileSourceDiagnostic,
} from "./device-profile-source.js";
import { SystemImages, systemImagePackage } from "./system-images.js";
import { PublishedImages } from "./published-images.js";
import { createAndroidDeviceInput } from "./input/index.js";
import { BOOT_SNAPSHOT, PROVISION_ESTIMATE_MS, SEED_MAKE_ESTIMATE_MS, Seeds } from "./seeds.js";
import { type RedroidBackendOptions, type RedroidTunnels } from "./redroid/index.js";
import { redroidSettingsOf, type RedroidSettings } from "./redroid/definition.js";
import { androidShared } from "./modules.js";
import type { AndroidNamedServices, AndroidServices } from "./services.js";
import type { PlatformDriverShared } from "../platform/index.js";
import { createAndroidScreenCapture, type ScreenTarget } from "./screen/index.js";
import { emulatorScreenTarget } from "./screen-target.js";
import { type AndroidSdkPaths, locateSdk } from "./sdk-paths.js";

export { AdbServerUnavailableError } from "./adb-server.js";
export { AndroidLicenseNotAcceptedError } from "./system-images.js";
export {
  type AndroidDriverConfig,
  androidDriverConfig,
  type AndroidEmulatorLaunchOptions,
} from "./definition.js";
export {
  ANDROID_PASSTHROUGH_TOOLS,
  REFUSED_ADB_SEQUENCES,
  REFUSED_ADB_VERB,
} from "./passthrough-rules.js";
import { withStop } from "../../shared/error-message/index.js";

const DEFAULT_BOOT_TIMEOUT_MS = 300_000;
// why: how long a lease waits for a ready emulator to answer adb before its grant (#2112); an emulator that dropped off adb is announced again and answers in seconds, so the boot timeout would only stall the request.
const CONFIRM_TIMEOUT_MS = 20_000;
// why: the reclaim estimates below price the two strategies `virtualReclaimStrategy` still names; the Android driver
// reclaims no virtual device (a released one is deleted), so they were measured on an M3 Pro against Pixel 8 / API 35
// when it did: 2.4-5.1s for the snapshot strategy.
const SNAPSHOT_RECLAIM_ESTIMATE_MS = 6_000;
// why: measured on the same hardware at 22.8-42.8s (median 31.7s) for the wipe strategy; the slow
// branch is the one quoted, so `Doctor` never reads a slow reclaim as stalled.
const WIPE_RECLAIM_ESTIMATE_MS = 32_000;

export interface AndroidDriverOptions {
  /**
   * why: Explicit legal consent for Android SDK licenses (`downloads.acceptAndroidLicenses`),
   * independent of the per-request download permission. Defaults to `false`: an install that
   * fails on an unaccepted license fails outright rather than accepting it silently.
   */
  readonly acceptAndroidLicenses?: boolean;
  readonly clock: Clock;
  readonly database: SqliteDatabase;
  readonly driverConfig: Readonly<Record<string, string | number | boolean>>;
  readonly deviceProfileSources?: readonly DeviceProfileSource[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  /**
   * why: The ABI this host runs natively (`hostAbiFor` of the host port's architecture), passed in
   * by the composition root so the image this driver prefers and the architecture `status.get`
   * reports come from the same reading.
   */
  readonly hostAbi: string;
  readonly idGenerator?: IdGenerator;
  readonly instanceId: string;
  // why: the input logs a device whose screen size it cannot read; nothing else in the driver logs through it.
  readonly logger?: Logger | undefined;
  readonly onDiagnostic?: (diagnostic: AndroidDriverDiagnostic) => void;
  readonly processRunner: ProcessRunner;
  readonly processSupervisor: ProcessSupervisor;
  /** why: reads Google's list of system images (ADR 0148); with none given every install reserves the estimate. */
  readonly publishedLists?: PublishedListReader | undefined;
  /** why: a settle judges its copy idle from the copy's own process tree (ADR 0090); with none given the driver offers no `settleSeed`. */
  readonly processTable?: ProcessTable | undefined;
  /** why: Windows reads the process table through a PowerShell child, so a settle polls it less often there; the host's own unless a test says otherwise. */
  readonly platform?: NodeJS.Platform | undefined;
  readonly simlockHome: string;
  readonly tcpProbe: TcpProbe;
  // why: both are optional so a host that leaves either out gets a driver without screen streams
  // rather than one that fails each stream it is asked for.
  readonly scrcpyServerPath?: string | undefined;
  readonly tcpStreamConnector?: TcpStreamConnector | undefined;
  // why: optional so a host that leaves it out gets a driver that offers no tunnels.
  readonly tcpListener?: TcpListenerFactory | undefined;
  readonly uid?: number;
  /** why: the daemon's pid is named in the staging directory of a new root. */
  readonly pid?: number;
  /** why: the driver's own keys of the `android` config section; without it emulators launch with the section's defaults. */
  readonly config?: Partial<AndroidDriverConfig> | undefined;
  /** why: the `android.redroid` settings the Redroid backend reads: which Docker engine it talks to. */
  readonly redroid?: RedroidSettings | undefined;
  /** why: the worker's `android.defaultImageTag`, which `advisories` checks against the images installed for the host CPU. */
  readonly defaultImageTag?: string | undefined;
}

export type AndroidDriverDiagnostic =
  | SnapshotColdBootDiagnostic
  | DeviceProfileSourceDiagnostic
  | HostGpuCheckedDiagnostic;

export class SdkMissingError extends Error {
  constructor(readonly searchedPaths: readonly string[]) {
    super(`Android SDK missing or incomplete; searched: ${searchedPaths.join(", ")}`);
    this.name = "SdkMissingError";
  }
}

type AndroidTargetFor = (
  device: VirtualDriverDevice | PhysicalDriverDevice,
) => Promise<ScreenTarget>;

export class AndroidDriver implements Driver {
  readonly platform = "android" as const;
  /** why: Simlock's adb server never re-attaches a transport it dropped (`ADB_EMU=0`), so a ready emulator is confirmed before it is granted (#2112). */
  readonly confirmReadyBeforeGrant = true;
  readonly settlesSeedsEarly = true;
  readonly defaultModels = ANDROID_DEFAULT_MODELS;
  readonly #adbServer: AdbServerSupervisor;
  readonly #adbPath: string;
  readonly #options: AndroidDriverOptions;
  readonly #adbServerPort: number;
  readonly #adbTools: AdbTools;
  readonly #avdConfigPart: AvdConfig;
  readonly #catalog: Catalog;
  readonly #ownership: Ownership;
  readonly #bootTimeoutMs: number;
  readonly #passthroughRules: PassthroughRules;
  readonly #clock: Clock;
  readonly #deviceTable: DeviceTable;
  readonly #deviceRoot: string;
  readonly #filesystem: Filesystem;
  readonly #hostGpu: HostGpu;
  readonly #legacyAvdHome: string;
  readonly #onDiagnostic: ((diagnostic: AndroidDriverDiagnostic) => void) | undefined;
  readonly #consolePorts: ConsolePorts;
  readonly #processRunner: ProcessRunner;
  readonly #physical: AndroidPhysicalHandler;
  readonly #emulator: Emulator;
  readonly #rootOptions: EnsureOwnedRootOptions;
  readonly #sdk: AndroidSdkPaths;
  readonly #systemImages: SystemImages;
  readonly #defaultImageTag: string | undefined;
  readonly #hostAbi: string;
  readonly #seeds: Seeds;
  readonly #publishedImages: PublishedImages;
  readonly screenCapture: ScreenCapture | undefined;
  settleSeed?: NonNullable<Driver["settleSeed"]>;
  readonly input: DeviceInputFactory | undefined;
  readonly deviceTcp: AndroidDeviceTcp | undefined;
  readonly appFiles: AppFiles;

  private constructor(
    options: AndroidDriverOptions,
    sdk: AndroidSdkPaths,
    deviceRoot: string,
    rootOptions: EnsureOwnedRootOptions,
    adbServer: AdbServerSupervisor,
    adbServerPort: number,
  ) {
    this.#adbServer = adbServer;
    this.#adbServerPort = adbServerPort;
    this.#options = options;
    this.#adbPath = sdk.adb;
    this.#adbTools = new AdbTools({
      adb: sdk.adb,
      adbServerPort,
      baseEnv: options.env,
      clock: options.clock,
      deviceRoot,
      emulator: sdk.emulator,
      processRunner: options.processRunner,
    });
    const launch = options.config?.emulator ?? DEFAULT_EMULATOR_LAUNCH;
    this.#hostGpu = new HostGpu({
      clock: options.clock,
      configured: { headless: launch.headless, gpu: launch.gpu },
      emulatorVersion: () => this.#emulator.version(),
      onChecked: options.onDiagnostic,
      table: new AndroidHostGpuTable(options.database),
    });
    this.#avdConfigPart = new AvdConfig({
      adb: sdk.adb,
      adbTools: this.#adbTools,
      filesystem: options.filesystem,
      idGenerator: idGeneratorFor(options),
      graphics: { headless: launch.headless, gpu: launch.gpu },
      cores: options.config?.emulator?.cores,
      seedOnlyInputs: seedOnlyInputs(),
    });
    this.#bootTimeoutMs = bootTimeoutFor(options);
    this.#ownership = new Ownership({
      adb: sdk.adb,
      adbTools: this.#adbTools,
      filesystem: options.filesystem,
    });
    this.#clock = options.clock;
    this.#deviceRoot = deviceRoot;
    this.#filesystem = options.filesystem;
    this.#onDiagnostic = options.onDiagnostic;
    this.#processRunner = options.processRunner;
    this.#physical = this.#physicalFor(options, sdk);
    this.#passthroughRules = new PassthroughRules({
      adb: sdk.adb,
      adbServerPort,
      adbTools: this.#adbTools,
      physical: {
        passthrough: (device, args, context) => this.#physical.passthrough(device, args, context),
        runAdb: (device, args, timeoutMs, signal) =>
          this.#physical.runAdb(device, args, timeoutMs, signal),
      },
      platform: this.platform,
      processRunner: options.processRunner,
    });
    this.appFiles = createAndroidAppFiles({
      filesystem: options.filesystem,
      runAdb: (device, args, timeoutMs, signal) =>
        this.#passthroughRules.runAdbOn(device, args, timeoutMs, signal),
      warn: (message, detail) => options.logger?.warn(message, detail),
    });
    this.#emulator = this.#emulatorFor(options, sdk, deviceRoot, adbServerPort);
    this.#rootOptions = rootOptions;
    this.#sdk = sdk;
    // why: Where an AVD Simlock made before it owned a root still sits: the AVD home the user
    // had configured then, or the SDK's own default. Used only by `findLegacy` /
    // `destroyLegacy` -- the fallback CP3 deleted from the driver proper, kept exactly here
    // because a stranded device cannot be found anywhere else (ADR 0001, Migration) -- and
    // read by `SystemImages.listComponents`, which counts the user's own AVDs there (ADR 0010 §8).
    this.#legacyAvdHome =
      options.env.ANDROID_AVD_HOME ?? join(options.homeDirectory, ".android", "avd");
    this.#defaultImageTag = options.defaultImageTag;
    this.#hostAbi = options.hostAbi;
    this.#systemImages = new SystemImages({
      acceptAndroidLicenses: options.acceptAndroidLicenses ?? false,
      clock: options.clock,
      deviceRoot,
      filesystem: options.filesystem,
      hostAbi: options.hostAbi,
      legacyAvdHome: this.#legacyAvdHome,
      processRunner: options.processRunner,
      sdk,
    });
    this.#deviceTable = new DeviceTable({
      adbTools: this.#adbTools,
      avdConfig: this.#avdConfigPart,
      avdmanager: sdk.avdmanager,
      baseEnv: options.env,
      deviceRoot,
      filesystem: options.filesystem,
      legacyAvdHome: this.#legacyAvdHome,
      ownership: this.#ownership,
      register: (consolePort) => this.#emulator.register(consolePort),
    });
    this.#publishedImages = new PublishedImages({
      clock: options.clock,
      hostAbi: options.hostAbi,
      logger: options.logger,
      reader: options.publishedLists,
    });
    const deviceTarget = this.#deviceTargetFor(options, sdk.adb, adbServerPort);
    const targetFor = this.#screenTargetFor(options, deviceTarget);
    this.screenCapture = this.#screenCaptureFor(options, targetFor);
    this.#offerSettle(options.processTable);
    this.input = this.#inputFor(options, targetFor);
    this.deviceTcp = this.#deviceTcpFor(options, deviceTarget);
    this.#consolePorts = new ConsolePorts({
      adbTools: this.#adbTools,
      allocator: portAllocatorFor(options.processRunner, sdk.adb),
      tcpProbe: options.tcpProbe,
    });
    this.#catalog = new Catalog({
      avdmanager: sdk.avdmanager,
      clock: options.clock,
      avdmanagerEnv: () => this.#adbTools.env(),
      deviceProfileSources: options.deviceProfileSources,
      env: options.env,
      filesystem: options.filesystem,
      homeDirectory: options.homeDirectory,
      onDiagnostic: this.#onDiagnostic,
      processRunner: options.processRunner,
      sdkRoot: sdk.root,
      systemImages: this.#systemImages,
    });
    this.#seeds = new Seeds({
      adb: sdk.adb,
      adbTools: this.#adbTools,
      avdConfig: this.#avdConfigPart,
      avdmanager: sdk.avdmanager,
      catalog: this.#catalog,
      clock: options.clock,
      bootTimeoutMs: this.#bootTimeoutMs,
      consolePorts: this.#consolePorts,
      database: options.database,
      deviceRoot,
      deviceTable: this.#deviceTable,
      emulator: this.#emulator,
      filesystem: options.filesystem,
      hostGpu: this.#hostGpu,
      idGenerator: idGeneratorFor(options),
      logger: options.logger,
      ownership: this.#ownership,
      platform: options.platform ?? process.platform,
      processRunner: options.processRunner,
      processTable: options.processTable,
      systemImages: this.#systemImages,
    });
  }

  /** why: a settle judges its copy from the process table; a driver given none offers no `settleSeed`, so core never asks it. */
  #offerSettle(processTable: ProcessTable | undefined): void {
    if (processTable === undefined) return;
    this.settleSeed = (sourceId, settleOptions) =>
      this.#seeds.settleSeed(processTable, sourceId, settleOptions);
  }

  #physicalFor(options: AndroidDriverOptions, sdk: AndroidSdkPaths): AndroidPhysicalHandler {
    return new AndroidPhysicalHandler({
      adb: sdk.adb,
      baseEnv: options.env,
      filesystem: options.filesystem,
      isBareShell: (args) => this.#passthroughRules.isBareShell(args),
      networkDevices: options.config?.networkDevices ?? false,
      processRunner: options.processRunner,
      tcpProbe: options.tcpProbe,
    });
  }

  #emulatorFor(
    options: AndroidDriverOptions,
    sdk: AndroidSdkPaths,
    deviceRoot: string,
    adbServerPort: number,
  ): Emulator {
    return new Emulator({
      adb: sdk.adb,
      adbServerPort,
      adbTools: this.#adbTools,
      clock: options.clock,
      deviceRoot,
      emulator: sdk.emulator,
      emulatorLaunch: options.config?.emulator,
      dnsServers: dnsServerList(options.config?.dnsServers),
      filesystem: options.filesystem,
      hostGpu: this.#hostGpu,
      onDiagnostic: options.onDiagnostic,
      ownership: this.#ownership,
      processRunner: options.processRunner,
      processTable: options.processTable,
      bootTimeoutMs: this.#bootTimeoutMs,
      tcpProbe: options.tcpProbe,
    });
  }

  // why: the screen and the input helper ride on the scrcpy server, so without its path they have no target even when a device port can be opened.
  #screenTargetFor(
    options: AndroidDriverOptions,
    deviceTarget: AndroidTargetFor | undefined,
  ): AndroidTargetFor | undefined {
    return options.scrcpyServerPath === undefined ? undefined : deviceTarget;
  }

  #deviceTcpFor(
    options: AndroidDriverOptions,
    target: AndroidTargetFor | undefined,
  ): AndroidDeviceTcp | undefined {
    if (options.tcpListener === undefined) return undefined;
    return createAndroidDeviceTcp({
      clock: options.clock,
      connector: options.tcpStreamConnector,
      listeners: options.tcpListener,
      target,
      isOwn: (device) => this.#ownership.deviceIsOwn(device),
      runAdb: (device, args, timeoutMs) => this.#passthroughRules.runAdbOn(device, args, timeoutMs),
      warn: (message, detail) => options.logger?.warn(message, detail),
    });
  }

  #deviceTargetFor(
    options: AndroidDriverOptions,
    adb: string,
    adbServerPort: number,
  ): AndroidTargetFor | undefined {
    const tcp = options.tcpStreamConnector;
    if (tcp === undefined) return undefined;
    const runner = options.processRunner;
    return async (device) =>
      isPhysicalDriverDevice(device)
        ? this.#physical.screenTargetFor(device, tcp)
        : emulatorScreenTarget(
            runner,
            adb,
            tcp,
            adbServerPort,
            () => this.#adbTools.env(),
            this.#adbTools.dataFor(device).serial,
            device,
          );
  }

  #screenCaptureFor(
    options: AndroidDriverOptions,
    targetFor: AndroidTargetFor | undefined,
  ): ScreenCapture | undefined {
    if (options.scrcpyServerPath === undefined || targetFor === undefined) return undefined;
    return createAndroidScreenCapture({
      clock: options.clock,
      filesystem: options.filesystem,
      serverPath: options.scrcpyServerPath,
      targetFor,
    });
  }

  // why: the input uses the same jar and the same targets as the stream, so it is offered exactly
  // when the stream is.
  #inputFor(
    options: AndroidDriverOptions,
    targetFor: AndroidTargetFor | undefined,
  ): DeviceInputFactory | undefined {
    if (options.scrcpyServerPath === undefined || targetFor === undefined) return undefined;
    return createAndroidDeviceInput({
      clock: options.clock,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      serverPath: options.scrcpyServerPath,
      targetFor,
    });
  }

  /**
   * why: Establishes everything containment rests on before the driver can be asked to do
   * anything: the AVD home this instance owns, and the private adb server its emulators
   * are reachable through. Both fail closed -- an `OwnedRootError` or an
   * `AdbServerUnavailableError` here costs the Android platform and nothing else, because
   * the alternatives are the user's own AVD directory and the machine's shared adb server,
   * which Simlock can prove nothing about (safety rule 9).
   */
  static async create(options: AndroidDriverOptions): Promise<AndroidDriver> {
    const sdk = await discoverSdk(options);
    const adbServerPort = configuredAdbServerPort(options);
    // why: Resolved once and shared: the root's staging directory, the AVD names, and the
    // provenance tokens all come from the same generator, so a caller that injected one
    // controls all three rather than two of them.
    const idGenerator = options.idGenerator ?? new SequentialIdGenerator();
    const rootOptions: EnsureOwnedRootOptions = {
      filesystem: options.filesystem,
      idGenerator,
      instanceId: options.instanceId,
      path: configuredDeviceRoot(options),
      platform: "android",
      ...(options.uid === undefined ? {} : { uid: options.uid }),
      ...(options.pid === undefined ? {} : { pid: options.pid }),
    };
    const deviceRoot = await ensureOwnedRoot(rootOptions);
    const adbServer = new AdbServerSupervisor({
      adbPath: sdk.adb,
      clock: options.clock,
      env: options.env,
      filesystem: options.filesystem,
      logPath: join(options.simlockHome, "logs", "adb-server.log"),
      port: adbServerPort,
      processRunner: options.processRunner,
      processSupervisor: options.processSupervisor,
      recordPath: join(options.simlockHome, "adb-server.json"),
      tcpProbe: options.tcpProbe,
    });
    await adbServer.start();

    const driver = new AndroidDriver(
      { ...options, idGenerator },
      sdk,
      deviceRoot,
      rootOptions,
      adbServer,
      adbServerPort,
    );
    await driver.#adoptRunningEmulators();
    return driver;
  }

  async #adoptRunningEmulators(): Promise<void> {
    await this.#deviceTable.reattachRunningEmulators();
  }

  get sdkPath(): string {
    return this.#sdk.root;
  }

  get deviceRoot(): string {
    return this.#deviceRoot;
  }

  /**
   * why: The same call `create` made, with the same arguments, because the proof *is* that call:
   * a cheaper second check here would be a second validator, free to drift from the one
   * every start is judged by. It is asked for immediately before Simlock destroys anything
   * inside this root, since between then and startup the path can have become a symlink, or
   * a `mv` can have left the user's own AVD home standing where this root was.
   */
  async revalidateRoot(): Promise<void> {
    await ensureOwnedRoot(this.#rootOptions);
  }

  async findLegacy(driverDeviceId: string): Promise<LegacyDevice | undefined> {
    return this.#deviceTable.findLegacy(driverDeviceId);
  }

  async destroyLegacy(device: DriverDevice): Promise<void> {
    await this.#deviceTable.destroyLegacy(device);
  }

  virtualLeaseEnvironment(): Readonly<Record<string, string>> {
    // why: without this their `adb` talks to the shared server, which cannot see the emulator.
    return { ANDROID_ADB_SERVER_PORT: String(this.#adbServerPort) };
  }

  /** why: an emulator's root is the process started for its console port; a phone and data that cannot be read have none. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    return isAndroidDriverData(device.driverData)
      ? emulatorRootOnPort(processes, device.driverData.port)
      : undefined;
  }

  leaseEnvironment(device: DriverDevice): Readonly<Record<string, string>> {
    if (isPhysicalDriverDevice(device)) {
      return { ANDROID_ADB_SERVER_PORT: "5037", ANDROID_SERIAL: device.deviceId };
    }
    // why: ADR 0119 §4: a settle's emulator shares the adb server with the leased one, so a plain `adb` needs the serial; an emulator with no address yet has none to give.
    return device.address === ""
      ? this.virtualLeaseEnvironment()
      : { ...this.virtualLeaseEnvironment(), ANDROID_SERIAL: device.address };
  }

  // why: one owner of the Redroid tunnels for the daemon's life, shared by every start of the backend.
  readonly #redroidTunnels: RedroidTunnels = {};

  /** why: ADR 0102 §1: the Redroid backend runs on this driver's adb, adb server, clock and ports, so the factory that starts it asks for them here and the SDK is found once. */
  redroidBackendOptions(): RedroidBackendOptions {
    const options = this.#options;
    const { context, cpus, host, memoryMiB } = options.redroid ?? {};
    const dnsServers = dnsServerList(options.config?.dnsServers);
    return {
      adb: this.#adbPath,
      adbServerPort: this.#adbServerPort,
      baseEnv: options.env,
      bootTimeoutMs: this.#bootTimeoutMs,
      clock: options.clock,
      docker: {
        ...(context === undefined ? {} : { context }),
        ...(host === undefined ? {} : { host }),
      },
      ...(options.scrcpyServerPath === undefined
        ? {}
        : { filesystem: options.filesystem, scrcpyServerPath: options.scrcpyServerPath }),
      idGenerator: idGeneratorFor(options),
      instanceId: options.instanceId,
      limits: { cpus, memoryMiB },
      ...(dnsServers === undefined ? {} : { dnsServers }),
      processRunner: options.processRunner,
      tcpProbe: options.tcpProbe,
      tunnels: this.#redroidTunnels,
      ...(options.tcpListener === undefined ? {} : { tcpListener: options.tcpListener }),
      ...(options.tcpStreamConnector === undefined
        ? {}
        : { tcpStreamConnector: options.tcpStreamConnector }),
    };
  }

  readonly passthroughTools = ANDROID_PASSTHROUGH_TOOLS;

  async passthrough(
    _tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand> {
    return await this.#passthroughRules.passthrough(device, args, context);
  }

  /**
   * why: Stops the adb server this driver started. Nothing else can: `ADB_REJECT_KILL_SERVER=1`
   * makes `adb kill-server` refuse Simlock too, and the spawned child is not unref'd, so a
   * shutdown that skipped this would leave both a server and a daemon that cannot exit.
   */
  async dispose(): Promise<void> {
    if (await this.#serverWanted()) {
      this.#adbServer.leave();
      return;
    }
    await this.#adbServer.stop();
  }

  /**
   * why: ADR 0131 I11: a backend that outlives the daemon (an emulator, a Redroid container) asks, through `keepWhile`, that the server stay. An emulator that outlives the daemon starts its own adb `fork-server` on this port once the server is gone, and the next daemon refuses that one as `occupied`; so the server stays while one asks and the next daemon adopts it. `adb devices` is read once and every ask is handed its text; an unreadable list, or an ask that fails, counts as no: the server is reaped as it always was.
   */
  async #serverWanted(): Promise<boolean> {
    if (this.#keepWhile.length === 0) return false;
    try {
      const result = await this.#processRunner.run(this.#sdk.adb, ["devices"], {
        env: this.#adbTools.env(),
        timeoutMs: ADB_DEVICES_TIMEOUT_MS,
      });
      if (result.code !== 0) return false;
      for (const ask of this.#keepWhile) {
        if (await ask(result.stdout).catch(() => false)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  readonly #keepWhile: ((attached: string) => Promise<boolean>)[] = [];

  /** why: ADR 0131 I11: what the platform lends its backends by name, next to the driver the emulator and phone backends are built over. */
  namedServices(): AndroidNamedServices {
    const options = this.#options;
    return {
      adbServer: {
        adb: this.#adbPath,
        env: () => this.#adbTools.env(),
        keepWhile: (ask) => {
          this.#keepWhile.push(ask);
        },
        port: this.#adbServerPort,
      },
      clock: options.clock,
      config: options.config ?? {},
      database: options.database,
      filesystem: options.filesystem,
      idGenerator: idGeneratorFor(options),
      ownedRoot: this.#deviceRoot,
      processRunner: options.processRunner,
      redroidBackendOptions: () => this.redroidBackendOptions(),
      sdk: this.#sdk,
      tcpProbe: options.tcpProbe,
    };
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    if (request.platform !== this.platform) {
      throw new Error(`Android driver cannot resolve ${request.platform} requests`);
    }

    return this.#catalog.resolveSpec(request);
  }

  async listSources(): Promise<readonly DriverSource[]> {
    return this.#seeds.listSources();
  }

  async saveSource(
    device: VirtualDriverDevice,
  ): Promise<{ sourceId: string; sizeBytes?: number; imageTag?: string }> {
    return this.#seeds.saveSource(device);
  }

  async destroySource(sourceId: string): Promise<void> {
    return this.#seeds.destroySource(sourceId);
  }

  async ensureSeed(spec: VirtualSpec): ReturnType<NonNullable<Driver["ensureSeed"]>> {
    return this.#seeds.ensureSeed(spec);
  }

  async needsSeedMake(spec: VirtualSpec): Promise<boolean> {
    return this.#seeds.needsSeedMake(spec);
  }

  async defaultSeedImageTag(spec: VirtualSpec): Promise<string | undefined> {
    return this.#seeds.defaultSeedImageTag(spec);
  }

  async provision(
    spec: VirtualSpec,
    options: { readonly source?: string; readonly signal?: AbortSignal } = {},
  ): Promise<DriverDevice> {
    return this.#seeds.provision(spec, options);
  }

  /**
   * why: Returns the device with its address re-read: see `Driver.makeReady` for why it is read here.
   *
   * `options.purpose === "recover"` boots and nothing else: a cold boot from disk, never a
   * snapshot load and never a wipe, since the device is still leased and its data is the
   * agent's.
   */
  async makeReady(
    device: DriverDevice,
    options?: { readonly purpose: "prepare" | "recover" | "confirm" },
  ): Promise<DriverDevice> {
    const data = this.#adbTools.dataFor(device);
    return this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      const confirming = options?.purpose === "confirm";
      // why: a ready emulator the driver holds no process for (after a daemon restart) is only probed and announced again, never started a second time.
      if (state.handle !== undefined || confirming) {
        const running = this.#consolePorts.onReservedPort(data, state);
        await this.#emulator.waitForReadiness(
          running,
          this.#clock.now(),
          undefined,
          undefined,
          confirming ? CONFIRM_TIMEOUT_MS : undefined,
        );
        // why: The device was already running (or booting) under this driver instance, so its mark
        // can't have gone stale. Re-mark anyway: this is the
        // single readiness transition that lets a caller re-lease an already-ready device
        // without ever seeing a moment where "ready" and "marked" disagree.
        await this.#avdConfigPart.writeMark(running);
        return { address: running.serial, deviceId: device.deviceId, driverData: running };
      }

      if (options?.purpose === "recover") {
        state.handle = await this.#emulator.start(data, ["-no-snapshot-load"], false);
        await this.#avdConfigPart.writeMark(data);
        return { address: data.serial, deviceId: device.deviceId, driverData: data };
      }

      if (data.avdHome !== undefined) {
        const copy = await this.#consolePorts.withReservedPort(data, state);
        state.handle = await this.#emulator.start(copy, ["-snapshot", BOOT_SNAPSHOT], true);
        await this.#avdConfigPart.writeMark(copy);
        return { address: copy.serial, deviceId: device.deviceId, driverData: copy };
      }

      // why: a device made before copies has no boot snapshot: it boots once with a wipe and is destroyed at its release.
      const booted = await this.#consolePorts.withReservedPort(data, state);
      state.handle = await this.#emulator.start(booted, ["-wipe-data", "-no-snapshot-load"], false);
      await this.#avdConfigPart.writeMark(booted);
      return { address: booted.serial, deviceId: device.deviceId, driverData: booted };
    });
  }

  // why: the loopback ports held for a phone's tunnels are freed after its reclaim, which removes no rule: only the ports no rule points to are freed. An emulator's are freed at its destroy.
  async reclaim(
    device: DriverDevice,
    options: { readonly clean: "standard" | "full" },
  ): Promise<ReclaimResult> {
    const result = await this.#reclaimDevice(device, options);
    if (isPhysicalDriverDevice(device)) await this.deviceTcp?.release(device);
    return result;
  }

  async #reclaimDevice(
    device: DriverDevice,
    _options: { readonly clean: "standard" | "full" },
  ): Promise<ReclaimResult> {
    if (isPhysicalDriverDevice(device)) {
      return this.#physical.reclaim(device);
    }
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  reclaimStrategy(
    device: DriverDevice,
    _options: { readonly clean: "standard" | "full" },
  ): "snapshot" | "wipe" | "uninstall" {
    if (isPhysicalDriverDevice(device)) return "uninstall";
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  async shutdown(device: DriverDevice): Promise<void> {
    const data = this.#adbTools.dataFor(device);
    await this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      await this.#emulator.shutdown(data, state.handle);
      state.handle = undefined;
    });
  }

  async destroy(device: DriverDevice): Promise<void> {
    const data = this.#adbTools.dataFor(device);
    await this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      // why: After a restart a stopped device's recorded port may be another device's (#52), so a
      // handle-less device is sent a kill only on a serial whose own answer names its AVD directory.
      if (state.handle !== undefined) {
        await this.#emulator.shutdown(this.#consolePorts.onReservedPort(data, state), state.handle);
        state.handle = undefined;
      } else if (state.restored === true) {
        await this.#emulator.stopUnowned(data);
      }
      if (data.avdHome === undefined) {
        await this.#adbTools.runOrThrow(
          this.#sdk.avdmanager,
          ["delete", "avd", "-n", data.avdName],
          { timeoutMs: AVDMANAGER_TIMEOUT_MS },
        );
      } else {
        await this.#filesystem.rm(data.avdHome);
      }
      this.#deviceTable.delete(data);
      if (state.port !== undefined) {
        this.#consolePorts.release(state.port);
      }
      await this.deviceTcp?.release({ ...device, physical: false as const });
    });
  }

  async listPresentPhysical(
    enrolled: readonly EnrolledPhysical[],
  ): Promise<readonly PresentPhysical[]> {
    return this.#physical.listPresentPhysical(enrolled);
  }

  async listAttachedPhysical(): Promise<readonly string[]> {
    return this.#physical.listAttachedPhysical();
  }

  async inspectPhysical(id: string): Promise<PhysicalInspection> {
    return this.#physical.inspectPhysical(id);
  }

  async advisories(): Promise<readonly DriverAdvisory[]> {
    const physical = await this.#physical.advisories();
    const hidden = await this.#catalog.hiddenProfiles();
    return [
      ...physical,
      ...(await this.#defaultImageTagAdvisories()),
      ...(await this.#hostGpuAdvisories()),
      ...hidden.map(({ libraryName, userName }) => ({
        code: "device-profile-hidden",
        message: `"${userName}" in devices.xml is not used: Simlock's own ${libraryName} profile answers to that name`,
      })),
    ];
  }

  // why: ADR 0120 §5: a worker whose host GPU check failed draws on the CPU, and says so with the reason the check kept.
  async #hostGpuAdvisories(): Promise<readonly DriverAdvisory[]> {
    // why: a version that cannot be read is no reason to drop the other advisories `doctor` lists; the warning waits for a read that works.
    const answer = await this.#hostGpu.notUsable().catch(() => undefined);
    if (answer === undefined) return [];
    return [
      {
        code: "host-gpu-not-usable",
        message: `Android emulators on this worker draw on the CPU, because the host GPU check failed with ${answer.emulatorVersion}: ${withStop(answer.detail)} An emulator whose screen changes can use several CPU cores. Set android.emulator.gpu to host to use the GPU anyway, or to auto to stop this warning.`,
      },
    ];
  }

  // why: ADR 0078 §4 -- a setting no image meets is advice, never a refusal; only host-CPU images count, since the worker's default tag never picks another CPU's.
  async #defaultImageTagAdvisories(): Promise<readonly DriverAdvisory[]> {
    const tag = this.#defaultImageTag;
    if (tag === undefined) return [];
    const hostImages = this.#systemImages.builtForHost(await this.#systemImages.installedImages());
    if (hostImages.some((image) => image.tag === tag)) return [];
    const installed =
      [...new Set(hostImages.map((image) => image.tag))].sort().join(", ") || "none";
    return [
      {
        code: "default-image-tag-not-installed",
        message: `android.defaultImageTag is "${tag}", but no installed system image for this machine's CPU (${this.#hostAbi}) has that tag (installed for ${this.#hostAbi}: ${installed}). Android leases that name no image tag get the image they would get without it.`,
      },
    ];
  }

  async listManaged(): Promise<DriverReality> {
    return this.#deviceTable.listManaged();
  }

  /** why: whether the SDK holds the emulator and the command-line tools: adb alone serves the phones, and the `avd` backend is then rejected. */
  // fallow-ignore-next-line unused-class-member -- read by the avd backend factory through the phone part it starts from.
  get sdkComplete(): boolean {
    return this.#sdk.partial !== true;
  }

  async listCatalog(): Promise<DriverCatalogEntry> {
    return this.#catalog.listCatalog();
  }

  estimate(
    estimate: DriverEstimate & { readonly operation: "boot"; readonly device: DriverDevice },
    spec: DeviceSpec,
  ): Promise<number>;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number | Promise<number> {
    switch (estimate.operation) {
      case "provision":
        return spec.physical || this.#seeds.hasFreshSeed(spec)
          ? PROVISION_ESTIMATE_MS
          : SEED_MAKE_ESTIMATE_MS;
      case "boot":
        if (estimate.device === undefined) return COLD_BOOT_ESTIMATE_MS;
        return this.#emulator.bootEstimate(estimate.device, estimate.purpose, spec);
      case "reclaim":
        if (spec.physical) return PHYSICAL_RECLAIM_ESTIMATE_MS;
        // why: the two clean levels price differently (the wipe strategy about five times the snapshot one);
        // the estimate follows the level asked for, never an average of the two.
        return virtualReclaimStrategy(estimate.clean) === "wipe"
          ? WIPE_RECLAIM_ESTIMATE_MS
          : SNAPSHOT_RECLAIM_ESTIMATE_MS;
    }
  }
  async toolVersions(): Promise<readonly DriverToolVersion[]> {
    return this.#systemImages.toolVersions();
  }

  async componentFootprint(
    component: string,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentFootprint> {
    return {
      ...(await this.#publishedImages.installBytes(component, options.signal)),
      path: this.#sdk.root,
    };
  }

  async findComponent(component: string): Promise<InstalledComponent | undefined> {
    return this.#systemImages.findComponent(component);
  }

  async installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult> {
    return this.#systemImages.installComponent(component, options);
  }

  async listComponents(): Promise<readonly DriverComponent[]> {
    return this.#systemImages.listComponents();
  }

  async removeComponent(
    receipt: ComponentReceipt,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentRemoval> {
    return removeListedComponent({
      list: () => this.#systemImages.listedImages(),
      platform: this.platform,
      receipt,
      remove: async ({ image }) => {
        const packageName = systemImagePackage(image.apiLevel, image.tag, image.abi);
        await this.#systemImages.uninstall(packageName, options);
        await this.#seeds.destroySeedsOf(packageName);
        return {};
      },
    });
  }
}

class SequentialIdGenerator implements IdGenerator {
  #next = 1;

  generate(): string {
    const value = this.#next;
    this.#next += 1;
    return String(value);
  }
}

/**
 * why: A `deviceRoot` that is not a usable path refuses this platform's *configuration*, which
 * costs Android and nothing else -- not the daemon. `"deviceRoot": true` and
 * `"deviceRoot": "devices/android"` are one keystroke apart, and killing the process over
 * the first would take iOS down with it and leave the reason unreachable, since `doctor`
 * needs a daemon to answer. `not-absolute` is the published vocabulary term for "this
 * names no usable directory"; nothing new is invented here.
 */
function configuredDeviceRoot(options: AndroidDriverOptions): string {
  const configured = options.driverConfig["deviceRoot"];

  if (configured !== undefined && typeof configured !== "string") {
    throw new OwnedRootError(
      `Refusing the android device root: drivers.android.deviceRoot must be an absolute path, but it is the ${typeof configured} ${JSON.stringify(configured)}`,
      "not-absolute",
      String(configured),
      "android",
    );
  }

  return configured ?? defaultAndroidDeviceRoot(options.simlockHome);
}

/**
 * why: The port is only read here; whether it can actually carry a server is the supervisor's
 * decision, so range and reserved-port checks are not duplicated. A value that is not a
 * number at all cannot reach that check as itself, and the event payload has nowhere to
 * put it -- hence the `0` stand-in, with the configured value named in the message.
 */
function configuredAdbServerPort(options: AndroidDriverOptions): number {
  const configured = options.driverConfig["adbServerPort"];

  if (configured !== undefined && typeof configured !== "number") {
    throw new AdbServerUnavailableError(
      `Refusing to run the android driver: drivers.android.adbServerPort must be a TCP port number, but it is the ${typeof configured} ${JSON.stringify(configured)}`,
      "invalid-port",
      0,
    );
  }

  return configured ?? DEFAULT_ADB_SERVER_PORT;
}

async function discoverSdk(options: AndroidDriverOptions): Promise<AndroidSdkPaths> {
  const location = await locateSdk(options.env, options.homeDirectory, options.filesystem);
  if (location.kind === "complete") {
    return location.paths;
  }
  if (location.adbOnly !== undefined) return location.adbOnly;
  throw new SdkMissingError(location.searched);
}

function idGeneratorFor(options: AndroidDriverOptions): IdGenerator {
  return options.idGenerator ?? new SequentialIdGenerator();
}

function bootTimeoutFor(options: AndroidDriverOptions): number {
  return options.config?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
}

/**
 * why: #1586: a snapshot taken on netsim's shared Wi-Fi joins no network under the per-emulator router for about a minute, so a seed made before the flag is stale. A saved baseline's hash leaves it out: its owner cannot remake it, so it stays usable.
 */
function seedOnlyInputs(): string[] {
  return [`wifi=${WIFI_PER_EMULATOR_FLAGS.join(" ")}`];
}

export function hostAbiFor(architecture: string): string {
  return architecture === "arm64" ? "arm64-v8a" : "x86_64";
}

export { PublishedImages } from "./published-images.js";
export { androidDeviceDataTableOf } from "./device-data.js";
export { androidSourceDataOwner } from "./source-data.js";
export { androidPrerequisites } from "./prerequisites.js";

function virtualReclaimStrategy(clean: "standard" | "full"): "snapshot" | "wipe" {
  return clean === "full" ? "wipe" : "snapshot";
}
export {
  adbModule,
  androidBackendModules,
  androidDeviceDataTable,
  androidShared,
  avdModule,
} from "./modules.js";
export type { AndroidServices } from "./services.js";

/**
 * why: ADR 0131: the daemon composes the Android platform from this index alone: the one driver the modules lend by name and what the platform driver keeps of it, built from the `android` config section whole (a backend's own keys, such as Redroid's, ride in it).
 */
export async function createAndroidServices(
  options: AndroidDriverOptions,
): Promise<{ readonly services: AndroidServices; readonly shared: PlatformDriverShared }> {
  const driver = await AndroidDriver.create({
    ...options,
    redroid: redroidSettingsOf(options.config),
  });
  return { services: androidServicesOf(driver), shared: androidShared(driver) };
}

/** why: the services a driver lends its backend modules; a test that builds a driver by hand opens the modules over the same. */
export function androidServicesOf(driver: AndroidDriver): AndroidServices {
  return { driver, ...driver.namedServices() };
}
