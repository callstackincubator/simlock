// why: every import here is type-only -- a value import through this file would pull a whole
// component into the router's own load and break the lazy command tree.
import type { SimlockAdminClient } from "../admin/index.js";
import type { EventEnvelope } from "../bus/index.js";
import type { DriverConfigEntry, ModuleConfigEntry } from "../core/config/index.js";
import type { PassthroughCommand } from "../client/index.js";
import type { RunTool } from "../instructions/index.js";
import type { Clock } from "../ports/clock/index.js";
import type {
  DaemonFlag,
  DaemonHome,
  DaemonLauncher,
  NpmCli,
  ServiceDefinition,
  ServiceManager,
} from "../ports/service/index.js";
import type { Filesystem, TreeArchive } from "../ports/filesystem/index.js";
import type { StdinLine, Terminal } from "../ports/host/index.js";
import type { HttpJsonClient, HttpStreamClient } from "../ports/http/index.js";
import type { TcpListenerFactory, TcpStreamConnector } from "../ports/tcp/index.js";
import type { WebSocketClientConnector } from "../ports/websocket/index.js";
import type { IpcConnector } from "../ports/link/index.js";
import type { ParentWatch } from "../ports/supervision/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { SystemStats } from "../ports/stats/index.js";
import type { RestartRecord } from "../updater/index.js";

export interface Signals {
  on(signal: "SIGHUP" | "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGHUP" | "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface Output {
  write(value: string): unknown;
  /** why: a stream says so of a terminal that is gone, and ends the process when nobody listens. */
  on?(event: "error", listener: () => void): unknown;
}

/** why: the CLI's own shape for "start the stdio MCP server and run until it closes";
 * `src/mcp/main.ts` has a runner of the same job under the same name and a different shape, so
 * this one is named for what the CLI holds rather than shared, which would couple the two. */
export type McpStdioLauncher = (options: {
  readonly daemonFlag: DaemonFlag;
  readonly requesterId: string;
  readonly workerEnv?: CopyAccess["workerEnv"];
  readonly remote?: {
    readonly url: string;
    readonly token: string;
    readonly allowInsecureHttp: boolean;
  };
}) => Promise<void>;

export interface ServiceSetup {
  readonly manager: ServiceManager | undefined;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** why: read only where the linger hint needs it; the lookup throws for a uid with no passwd entry. */
  readonly user: () => string;
  readonly root: string;
  readonly nodePath: string;
  readonly mainPath: string;
  /** why: #2788: the Node this command runs, which a service installed with an older one is compared with; absent, `process.versions.node`. */
  readonly nodeVersion?: string;
}

export interface CliServiceAccess {
  readonly manager: ServiceManager | undefined;
  readonly platform: NodeJS.Platform;
  /** why: read only where the linger hint needs it; the lookup throws for a uid with no passwd entry. */
  readonly user: () => string;
  readonly definition: () => Promise<ServiceDefinition>;
  /** why: install checks the config the daemon will load before it registers a service that would restart a daemon refusing it. */
  readonly checkConfig: () => Promise<void>;
  /** why: ADR 0134 §1: the home a LaunchDaemon gives the daemon, which launchd would not set. */
  readonly home: string;
  /** why: ADR 0134 §6: the settings that show devices in a window; that needs the screen, so `install --at-boot` refuses them. */
  readonly windowSettings: () => Promise<readonly string[]>;
  /** why: the update this role's updater runs right now, also with no daemon; `uninstall` waits for its end. Absent where no process can be looked up. */
  readonly updater?: () => Promise<{ readonly to: string } | undefined>;
  /** why: what the helper of this role's last restart left: a stop waits for a live one, and `restart` for its end. Absent where no process can be looked up. */
  readonly restart?: () => Promise<RestartRecord | undefined>;
  /** why: #2788: the Node this command runs; absent, `process.versions.node`. */
  readonly nodeVersion?: string | undefined;
  /** why: a copy in npm's npx cache goes away with it, and a service would record its path. */
  readonly fromNpx?: boolean;
}

/** why: the copies of Simlock `setup` chooses between: the one that runs, and the one npm installed globally, which stays. */
export interface CopyAccess {
  readonly packageRoot: string;
  readonly version: () => Promise<string>;
  /** why: the npm of the Node that runs this command, the one `simlock update` checks an install against. */
  readonly npm: () => Promise<Pick<NpmCli, "view" | "globalRoot" | "install">>;
  /** why: npm was asked to run `simlock`, whichever copy it chose. */
  readonly viaNpx: boolean;
  /** why: this setup goes on from one in another copy, which has asked and shown what comes first; the value is how it got this copy. */
  readonly continued: "installed" | "updated" | "present" | undefined;
  /** why: `PATH` as the person's shell has it, without the folders npm adds. */
  readonly path: string;
  /** why: Windows' `PATHEXT`. */
  readonly pathExtensions?: string | undefined;
  /** why: for a worker, which outlives the npx run that starts it. Absent when npx started nothing. */
  readonly workerEnv?: NodeJS.ProcessEnv | undefined;
  /** why: runs another copy in this terminal until it ends, without npm's variables, and answers its exit code. */
  readonly run: (
    packageRoot: string,
    args: readonly string[],
    options?: {
      readonly continued?: CopyAccess["continued"];
      /** why: with `--json` stdout is the report alone. */
      readonly stdout?: "stderr";
    },
  ) => Promise<number>;
}

/** why: set by the router when a command runs against a farm (`--url` or `SIMLOCK_URL`); `token` is what `--token` or `--token-file` gave, else `SIMLOCK_TOKEN`, and may be missing. */
export interface RemoteFarm {
  readonly url: string;
  readonly token: string | undefined;
  /** why: `--allow-insecure-http`, and the variable's raw value; the farm URL check judges them, so a command that checks none never refuses a stale one. */
  readonly allowInsecureHttpFlag: boolean;
  readonly allowInsecureHttpVariable: string | undefined;
}

export interface CliEnvironment {
  readonly remote?: RemoteFarm | undefined;
  /** why: the raw `SIMLOCK_ALLOW_INSECURE_HTTP`, unjudged: only a farm URL check reads it, so a leftover value never breaks a command that checks none. */
  readonly allowInsecureHttpFromEnv?: string | undefined;
  readonly clock: Clock;
  readonly configPath: string;
  readonly daemonHome: DaemonHome;
  readonly requesterId: string;
  /** why: the MCP server's requester differs from the CLI's own in the fallback it takes when no agent names itself. */
  readonly mcpRequesterId: string;
  /** why: with no `SIMLOCK_AGENT_ID` and no agent session the requester is this process, which no later command of a shell can name. */
  readonly requesterIsProcess?: boolean;
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly codexHome?: string | undefined;
  /** why: `setup` lists iOS in its machine summary only on a macOS host, where the daemon has an iOS driver. */
  readonly hostPlatform?: NodeJS.Platform | undefined;
  readonly runTool: RunTool;
  readonly filesystem: Filesystem;
  /** why: `untilStarted` makes a launch return only once the daemon has left `starting`, so a start that fails after its first answer is reported as the daemon's own error. */
  readonly connectAdmin: (
    resolveCredential: () => Promise<string | undefined>,
    // why: aborting closes the connection, and then no daemon is launched or waited for.
    options?: { readonly untilStarted?: boolean; readonly signal?: AbortSignal },
  ) => Promise<SimlockAdminClient>;
  readonly connectExistingAdmin: (
    resolveCredential: () => Promise<string | undefined>,
    // why: aborting closes a connection that never finished its hello, so the process can end.
    options?: { readonly signal?: AbortSignal },
  ) => Promise<SimlockAdminClient>;
  /** why: only a refused or missing endpoint proves no daemon is there; `config set` then writes the file itself (ADR 0099 §1). */
  readonly isDaemonAbsent: (error: unknown) => Promise<boolean>;
  /** why: a daemon stopping refuses connections while it still holds its socket; the endpoint going away is the proof it is gone. */
  readonly daemonEndpointPresent: () => Promise<boolean>;
  readonly adminTokenFromEnv?: string;
  /** why: `SIMLOCK_BASELINE` names the baseline a lease asks for when `--baseline` is absent. */
  readonly baselineFromEnv?: string;
  /** why: `SIMLOCK_RUN` names the run id a lease carries when `--run` is absent; empty is unset, and the command checks it. */
  readonly runFromEnv?: string;
  /** why: on GitHub Actions the run id falls back to `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT, else 1>`; the command drops a value that fails the run id rule. */
  readonly githubRunFromEnv?: string;
  readonly readAdminTokenFile: () => Promise<string | undefined>;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** why: when it aborts, the command was stopped and waits no longer for a daemon: every connection made here closes. It ends no write. */
  readonly waitsEnd?: AbortSignal | undefined;
  readonly readConfigFile: () => Promise<unknown>;
  /** why: ADR 0132: the file goes through the one writer; `carried` keeps the text `readConfigFile` last read in a backup first, and the answer says where. */
  readonly writeConfigFile: (
    contents: Record<string, unknown>,
    saved?: { readonly carried: boolean },
  ) => Promise<{ readonly backup?: { readonly path: string; readonly kept: boolean } } | void>;
  /** why: `read` is the file as it was read and the change's keys, so a refusal can say where the file sets a value (I6). */
  readonly validateConfig: (
    merged: Record<string, unknown>,
    read?: { readonly original: unknown; readonly keys: readonly string[] },
  ) => Promise<void>;
  /** why: the driver and module entries whose migrations a change carries over. */
  readonly configMigrationEntries: () => Promise<{
    readonly driverSections: readonly DriverConfigEntry[];
    readonly modules: readonly ModuleConfigEntry[];
  }>;
  readonly service?: CliServiceAccess;
  readonly copy?: CopyAccess | undefined;
  /** why: `setup` alone sets up both daemons of a machine, and each has its folder, its service and its admin token. */
  readonly daemonOf?: (role: DaemonHome["role"]) => Promise<CliEnvironment>;
  readonly readLogFile?: () => Promise<string>;
  readonly followLogFile?: () => Promise<void>;
  readonly readEventHistory: (sinceTs: number) => Promise<readonly EventEnvelope[]>;
  readonly loadMcpStdio?: () => Promise<McpStdioLauncher>;
  readonly runMcpStdio?: McpStdioLauncher;
  readonly signals: Signals;
  readonly parentPid?: number;
  readonly parentWatch?: ParentWatch;
  readonly stderr: Output;
  readonly stdout: Output;
  /** why: `simlock files get` prints a binary file as it is, which a string sink would re-encode. */
  readonly stdoutBytes: (bytes: Uint8Array) => unknown;
  /** why: a remote `simlock adb` writes the command's stderr as the bytes it wrote, as a local passthrough does. */
  readonly stderrBytes: (bytes: Uint8Array) => unknown;
  readonly confirm?: ((question: string) => Promise<boolean>) | undefined;
  /** why: `simlock setup` asks its questions here, key by key; absent, nobody can answer. */
  readonly terminal?: Terminal | undefined;
  readonly runPassthrough?: (command: PassthroughCommand) => Promise<number>;
  /** why: `simlock tunnel` reaches a worker or gateway over HTTP and WebSocket, not the daemon's socket; each port loads its adapter on first use. */
  readonly webSocket: WebSocketClientConnector;
  readonly httpJson: HttpJsonClient;
  /** why: `simlock files` moves a file of any size over HTTP, which the capped GET of `httpJson` cannot. */
  readonly httpStream: HttpStreamClient;
  /** why: `simlock files put <folder>` packs a folder as a tar stream; the package loads on the first call. */
  readonly archive: TreeArchive;
  readonly tcpStreams: TcpStreamConnector;
  /** why: a `forward` tunnel listens on the caller's loopback port; the adapter loads on first use. */
  readonly tcpListeners: TcpListenerFactory;
  /** why: `simlock tunnel emulator adb` runs the caller's own adb; absent, adb is not found. */
  readonly processRunner?: ProcessRunner | undefined;
  /** why: `simlock device allow-camera` asks macOS for this program's Camera permission, so it runs the very file the daemon runs. */
  readonly usbCaptureProgram?: string | undefined;
  /** why: the commands that may be the caller's adb, in the order they are tried: `adb` on the PATH, then each Android SDK folder's `platform-tools`. */
  readonly adbCandidates?: readonly string[] | undefined;
  /** why: `SIMLOCK_URL` and `SIMLOCK_TOKEN` name the farm every command reaches, and the credential it sends, when no `--url`, `--token` or `--token-file` does. */
  readonly tunnelUrl?: string;
  readonly tunnelToken?: string;
  readonly readStdin?: () => Promise<string>;
  /** why: `--token -` takes one line and leaves the rest of stdin to the tool a passthrough runs. */
  readonly stdinLine: StdinLine;
}

export interface CliEnvironmentPorts {
  readonly filesystem: Filesystem;
  readonly clock: Clock;
  readonly systemStats: SystemStats;
  readonly ipc: IpcConnector;
  readonly launcher: DaemonLauncher;
  readonly daemonHome: DaemonHome;
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly codexHome?: string | undefined;
  readonly hostPlatform?: NodeJS.Platform | undefined;
  readonly runTool: RunTool;
  readonly service?: ServiceSetup;
  readonly copy?: CopyAccess;
  readonly parentWatch?: ParentWatch;
  readonly signals?: Signals;
  readonly stderr?: Output;
  readonly stdout?: Output;
  readonly confirm?: ((question: string) => Promise<boolean>) | undefined;
  /** why: `simlock setup` asks its questions here, key by key; absent, nobody can answer. */
  readonly terminal?: Terminal | undefined;
  readonly runPassthrough?: (command: PassthroughCommand) => Promise<number>;
  readonly readStdin?: () => Promise<string>;
  readonly stdinLine?: StdinLine;
  readonly parentPid?: number;
  readonly webSocket?: WebSocketClientConnector;
  readonly httpJson?: HttpJsonClient;
  readonly httpStream?: HttpStreamClient;
  readonly archive?: TreeArchive;
  readonly tcpStreams?: TcpStreamConnector;
  readonly tcpListeners?: TcpListenerFactory;
  readonly processRunner?: ProcessRunner;
  readonly usbCaptureProgram?: string;
}
