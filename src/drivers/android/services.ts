import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import type { ProcessTable } from "../../ports/supervision/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../ports/tcp/index.js";
import type { AvdDiagnostic } from "./backends/avd/index.js";
import type { AndroidChannels } from "./channels.js";
import type { AndroidSection } from "./definition.js";
import type { DeviceProfileSource } from "./device-profile-source.js";
import type { AndroidSdkPaths } from "./sdk-paths.js";

/** why: what a backend of the platform reports outside a verb, for the daemon to log or emit. */
export type AndroidDriverDiagnostic = AvdDiagnostic;

/** why: ADR 0131 I11: Simlock's own adb server, which the platform starts and a backend uses by name: its program, its port, the environment that reaches it, and a way to ask that it outlive the daemon. */
export interface AndroidAdbServer {
  readonly adb: string;
  readonly port: number;
  env(): NodeJS.ProcessEnv;
  /** why: called by a backend's `open`: at the stop the server reads `adb devices` once, hands every `ask` that text, and stays up when one says yes, so what survives the daemon (an emulator, a container) is not lost with the server. */
  keepWhile(ask: (attached: string) => Promise<boolean>): void;
}

/** why: ADR 0131 I11: what the Android platform lends to its backend modules by name, never the driver, so a module imports no other module. */
export interface AndroidServices {
  /** why: Explicit legal consent for Android SDK licenses (`downloads.acceptAndroidLicenses`), independent of the per-request download permission; without it an install that meets an unaccepted license fails outright. */
  readonly acceptAndroidLicenses: boolean;
  readonly adbServer: AndroidAdbServer;
  /** why: the environment the daemon started with; `adbServer.env()` is the one that reaches Simlock's own server and AVD home. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly bootTimeoutMs: number;
  readonly channels: AndroidChannels;
  readonly clock: Clock;
  /** why: the `android` config section whole; a backend reads its own keys of it. */
  readonly config: AndroidSection;
  readonly database: SqliteDatabase;
  /** why: the worker's `android.defaultImageTag`, which an advisory checks against the images installed for the host CPU. */
  readonly defaultImageTag?: string | undefined;
  readonly deviceProfileSources?: readonly DeviceProfileSource[] | undefined;
  /** why: the worker's `android.dnsServers` as a list; unset leaves each backend's own DNS. */
  readonly dnsServers?: readonly string[] | undefined;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  /** why: The ABI this host runs natively (`hostAbiFor` of the host port's architecture), so the image a backend prefers and the architecture `status.get` reports come from the same reading. */
  readonly hostAbi: string;
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly logger?: Logger | undefined;
  readonly onDiagnostic?: ((diagnostic: AndroidDriverDiagnostic) => void) | undefined;
  readonly ownedRoot: string;
  /** why: Windows reads the process table through a PowerShell child, so a settle polls it less often there. */
  readonly platform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
  /** why: a settle judges its copy idle from the copy's own process tree (ADR 0090); with none given no backend settles. */
  readonly processTable?: ProcessTable | undefined;
  /** why: reads Google's list of system images (ADR 0148); with none given every install reserves the estimate. */
  readonly publishedLists?: PublishedListReader | undefined;
  /** why: without it no backend offers a screen stream or input. */
  readonly scrcpyServerPath?: string | undefined;
  readonly sdk: AndroidSdkPaths;
  readonly tcpListener?: TcpListenerFactory | undefined;
  readonly tcpProbe: TcpProbe;
  readonly tcpStreamConnector?: TcpStreamConnector | undefined;
}
