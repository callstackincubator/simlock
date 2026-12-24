import { join } from "node:path";

import {
  ensureOwnedRoot,
  type EnsureOwnedRootOptions,
  OwnedRootError,
} from "../device-root/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { ProcessSupervisor, ProcessTable } from "../../ports/supervision/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../ports/tcp/index.js";
import type { PlatformDriverShared } from "../platform/index.js";
import { AdbServerSupervisor, AdbServerUnavailableError } from "./adb-server.js";
import { createAndroidAdbServer } from "./adb-server-service.js";
import { createAndroidChannels } from "./channels.js";
import {
  androidDriverConfig,
  type AndroidSection,
  DEFAULT_ADB_SERVER_PORT,
  defaultAndroidDeviceRoot,
  dnsServerList,
} from "./definition.js";
import type { DeviceProfileSource } from "./device-profile-source.js";
import { ANDROID_PASSTHROUGH_TOOLS, PassthroughRules } from "./passthrough-rules.js";
import { ANDROID_DEFAULT_MODELS } from "./profiles/index.js";
import { type AndroidSdkPaths, locateSdk, sdkToolVersions } from "./sdk-paths.js";
import type { AndroidDriverDiagnostic, AndroidServices } from "./services.js";

export { AdbServerUnavailableError } from "./adb-server.js";
export {
  AndroidLicenseNotAcceptedError,
  androidSourceDataOwner,
  PublishedImages,
} from "./backends/avd/index.js";
export type { AndroidEmulatorLaunchOptions } from "./backends/avd/definition.js";
export { androidDriverConfig, type AndroidSection } from "./definition.js";
export { androidDeviceDataTableOf } from "./device-data.js";
export { androidBackendModules, androidDeviceDataTable } from "./modules.js";
export {
  ANDROID_PASSTHROUGH_TOOLS,
  REFUSED_ADB_SEQUENCES,
  REFUSED_ADB_VERB,
} from "./passthrough-rules.js";
export { androidPrerequisites } from "./prerequisites.js";
export type { AndroidDriverDiagnostic, AndroidServices } from "./services.js";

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
  /** why: reads Google's list of system images (ADR 0148); with none given every install reserves the estimate. */
  readonly publishedLists?: PublishedListReader | undefined;
  readonly processRunner: ProcessRunner;
  readonly processSupervisor: ProcessSupervisor;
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
  /** why: the `android` config section whole: each backend reads its own key of it; a key it lacks has the section's default. */
  readonly config?: AndroidSection | undefined;
  /** why: the worker's `android.defaultImageTag`, which `advisories` checks against the images installed for the host CPU. */
  readonly defaultImageTag?: string | undefined;
}

export class SdkMissingError extends Error {
  constructor(readonly searchedPaths: readonly string[]) {
    super(`Android SDK missing or incomplete; searched: ${searchedPaths.join(", ")}`);
    this.name = "SdkMissingError";
  }
}

/**
 * why: ADR 0131 I4: Establishes everything containment rests on before any backend can be opened:
 * the AVD home this instance owns, and the private adb server its devices are reachable through.
 * Both fail closed -- an `OwnedRootError` or an `AdbServerUnavailableError` here costs the Android
 * platform and nothing else, because the alternatives are the user's own AVD directory and the
 * machine's shared adb server, which Simlock can prove nothing about (safety rule 9). What it
 * answers is what the backends are lent by name (`services`) and what the platform driver keeps
 * itself (`shared`).
 */
export async function createAndroidServices(
  options: AndroidDriverOptions,
): Promise<{ readonly services: AndroidServices; readonly shared: PlatformDriverShared }> {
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
  const ownedRoot = await ensureOwnedRoot(rootOptions);
  const supervisor = new AdbServerSupervisor({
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
  await supervisor.start();
  const adbServer = createAndroidAdbServer({
    adb: sdk.adb,
    baseEnv: options.env,
    ownedRoot,
    port: adbServerPort,
    processRunner: options.processRunner,
    supervisor,
  });
  const config = options.config ?? {};
  const services: AndroidServices = {
    acceptAndroidLicenses: options.acceptAndroidLicenses ?? false,
    adbServer: adbServer.service,
    baseEnv: options.env,
    bootTimeoutMs: config.bootTimeoutMs ?? androidDriverConfig.defaults.bootTimeoutMs,
    channels: createAndroidChannels(options),
    clock: options.clock,
    config,
    database: options.database,
    defaultImageTag: options.defaultImageTag,
    deviceProfileSources: options.deviceProfileSources,
    dnsServers: dnsServerList(config.dnsServers),
    filesystem: options.filesystem,
    homeDirectory: options.homeDirectory,
    hostAbi: options.hostAbi,
    idGenerator,
    instanceId: options.instanceId,
    logger: options.logger,
    onDiagnostic: options.onDiagnostic,
    ownedRoot,
    platform: options.platform ?? process.platform,
    processRunner: options.processRunner,
    processTable: options.processTable,
    publishedLists: options.publishedLists,
    scrcpyServerPath: options.scrcpyServerPath,
    sdk,
    tcpListener: options.tcpListener,
    tcpProbe: options.tcpProbe,
    tcpStreamConnector: options.tcpStreamConnector,
  };
  const rules = new PassthroughRules({ adb: sdk.adb, adbServerPort });
  const shared: PlatformDriverShared = {
    // why: Simlock's adb server never re-attaches a transport it dropped (`ADB_EMU=0`), so a ready device is confirmed before it is granted (#2112).
    confirmReadyBeforeGrant: true,
    defaultModels: ANDROID_DEFAULT_MODELS,
    deviceRoot: ownedRoot,
    dispose: adbServer.dispose,
    // why: only a command that names no device comes here; a device's goes to its backend.
    passthrough: async (_tool, _device, args, context) =>
      await rules.passthrough(undefined, args, context),
    passthroughTools: ANDROID_PASSTHROUGH_TOOLS,
    /**
     * why: The same call that proved the root at the start, with the same arguments, because the
     * proof *is* that call: a cheaper second check here would be a second validator, free to drift
     * from the one every start is judged by. It is asked for immediately before Simlock destroys
     * anything inside this root, since between then and startup the path can have become a symlink,
     * or a `mv` can have left the user's own AVD home standing where this root was.
     */
    revalidateRoot: async () => {
      await ensureOwnedRoot(rootOptions);
    },
    toolVersions: () => sdkToolVersions(sdk, options.filesystem),
    // why: without this their `adb` talks to the shared server, which cannot see the emulator.
    virtualLeaseEnvironment: () => ({ ANDROID_ADB_SERVER_PORT: String(adbServerPort) }),
  };
  return { services, shared };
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

export function hostAbiFor(architecture: string): string {
  return architecture === "arm64" ? "arm64-v8a" : "x86_64";
}
