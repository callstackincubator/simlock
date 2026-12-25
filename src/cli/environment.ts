// why: nothing heavy is imported statically here -- `loadConfig`, the module registry, the
// event-history reader and the admin client load inside the closures that use them, so building
// an environment costs what it always cost while loading this file costs almost nothing.
import { join } from "node:path";

import { resolveRequesterId } from "../agent-identity/index.js";
import type { SimlockAdminClient } from "../admin/index.js";
import type { DriverConfigEntry, ModuleConfigEntry } from "../core/config/index.js";
import type { BackendDefinition } from "../driver-api/index.js";
import type { Clock } from "../ports/clock/index.js";
import type {
  DaemonExit,
  DaemonHome,
  DaemonLauncher,
  LaunchedDaemon,
} from "../ports/service/index.js";
import type { Filesystem, TreeArchive } from "../ports/filesystem/index.js";
import type { StdinLine } from "../ports/host/index.js";
import type { HttpStreamClient } from "../ports/http/index.js";
import type { IpcConnector } from "../ports/link/index.js";
import type { ParentWatch, ParentWatchHandle } from "../ports/supervision/index.js";
import { UsageError } from "./usage-error.js";
import { readLogFile } from "./log-file.js";
import { isInNpxCache, withoutNpm } from "./npx.js";
import { readPipedStdin } from "./stdio.js";
import type { CliEnvironment, CliEnvironmentPorts, CliServiceAccess, Output } from "./types.js";
import { ConfigError } from "../shared/validation/index.js";
import { errorMessage } from "../shared/error-message/index.js";

const EXIT_GRACE_MS = 2_000;
// why: a daemon whose start failed is already stopping when it answers, so its stopping refusal is the failed start.
const STARTING_FAILURE_CODES: ReadonlySet<string> = new Set([
  "DAEMON_CONNECTION_LOST",
  "DAEMON_STOPPING",
]);
// why: the daemon bounds its own startup read at STARTUP_READ_LIMIT_MS, so the CLI waits past it before it calls a daemon that is still starting stuck.
const STARTING_WAIT_EXTRA_MS = 30_000;

// why: the archive adapter, and the tar package behind it, load on the first folder a command moves.
function lazyArchive(filesystem: Filesystem): TreeArchive {
  let loaded: Promise<TreeArchive> | undefined;
  const archive = (): Promise<TreeArchive> =>
    (loaded ??= import("../ports/filesystem/index.js").then(
      ({ NodeTreeArchive }) => new NodeTreeArchive(filesystem),
    ));
  return {
    check: async (path, links) => (await archive()).check(path, links),
    pack: (path, options) => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return new ReadableStream<Uint8Array>({
        cancel: async (reason) => reader?.cancel(reason),
        pull: async (controller) => {
          reader ??= (await archive()).pack(path, options).getReader();
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
      });
    },
    unpack: async (root, stream, options) => (await archive()).unpack(root, stream, options),
  };
}

// why: the adapter loads on the first transfer, so a command that moves no file never loads node:http for it.
function httpStreamOf(supplied: HttpStreamClient | undefined): HttpStreamClient {
  return (
    supplied ?? {
      request: async (request) => {
        const { NodeHttpStreamClient } = await import("../ports/http/index.js");
        return new NodeHttpStreamClient().request(request);
      },
    }
  );
}

// why: a real stream takes the bytes as they are; a sink a test or a host supplied is a text sink, so the bytes go to it as text.
function bytesSinkOf(
  real: NodeJS.WriteStream,
  supplied: Output | undefined,
): (bytes: Uint8Array) => unknown {
  return supplied === undefined
    ? (bytes) => real.write(bytes)
    : (bytes) => supplied.write(Buffer.from(bytes).toString("utf8"));
}

interface LaunchOptions {
  readonly untilStarted?: boolean;
  readonly signal?: AbortSignal;
}

class AutoLaunchAdminConnector {
  private startupDeadline: number | undefined;
  private launched: LaunchedDaemon | undefined;

  constructor(
    private readonly connectClient: (
      resolveCredential: () => Promise<string | undefined>,
      signal?: AbortSignal,
    ) => Promise<SimlockAdminClient>,
    private readonly clock: Clock,
    private readonly launcher: DaemonLauncher,
    private readonly checkConfig: () => Promise<void>,
    private readonly role: DaemonHome["role"],
  ) {}

  async connect(
    resolveCredential: () => Promise<string | undefined>,
    options: LaunchOptions | undefined = undefined,
  ): Promise<SimlockAdminClient> {
    try {
      return await this.attempt(resolveCredential, options);
    } catch (error: unknown) {
      if (!(await isUnavailable(error))) throw error;
    }
    const launched = await this.launch(options);
    this.launched = launched;
    let exit: DaemonExit | undefined;
    void launched.exited.then((value) => {
      exit = value;
    });
    // why: the constant lives in the service family, which loads on the first connection that needs it.
    const { DAEMON_STARTUP_TIMEOUT_MS } = await import("../ports/service/index.js");
    const deadline = this.clock.now() + DAEMON_STARTUP_TIMEOUT_MS;
    this.startupDeadline = deadline;
    let lastError: unknown;
    while (this.clock.now() < deadline) {
      try {
        const client = await this.attempt(resolveCredential, options);
        return options?.untilStarted === true ? await this.untilStarted(client, launched) : client;
      } catch (error: unknown) {
        await this.failStoppingStart(error, options, launched);
        if (!(await isUnavailable(error))) throw error;
        lastError = error;
        if (exit !== undefined)
          return await this.connectAfterExit(launched, exit, resolveCredential, options);
        await new Promise<void>((resolve) => this.clock.setTimer(50, resolve));
      }
    }
    throw await this.startTimedOut(launched, lastError, options);
  }

  private async startTimedOut(
    launched: LaunchedDaemon,
    lastError: unknown,
    options: LaunchOptions | undefined,
  ): Promise<Error> {
    // why: an abort in the last wait before the limit is no daemon that failed to start.
    await endIfAborted(options?.signal);
    const output = await launched.readOutput().catch(() => "");
    const { SimlockError } = await import("../contract/errors/index.js");
    const { startTimeoutMessage } = await import("../ports/service/index.js");
    return new SimlockError(
      "DAEMON_STARTUP_FAILED",
      "transport",
      startTimeoutMessage(errorMessage(lastError), output),
      {},
    );
  }

  private attempt(
    resolveCredential: () => Promise<string | undefined>,
    options: LaunchOptions | undefined,
  ): Promise<SimlockAdminClient> {
    return this.finishConnection(this.connectClient(resolveCredential, options?.signal), options);
  }

  private async launch(options: LaunchOptions | undefined): Promise<LaunchedDaemon> {
    await this.checkConfig();
    await endIfAborted(options?.signal);
    return this.launcher.launch();
  }

  /** why: the first `status.get` answer arrives while the daemon is still converging, and a start that fails later (an HTTP port it cannot bind) must not be reported as running. */
  private async untilStarted(
    client: SimlockAdminClient,
    launched: LaunchedDaemon,
  ): Promise<SimlockAdminClient> {
    const { isSimlockError, SimlockError } = await import("../contract/errors/index.js");
    const { STARTUP_READ_LIMIT_MS } = await import("../core/index.js");
    const giveUpAt = this.clock.now() + STARTUP_READ_LIMIT_MS + STARTING_WAIT_EXTRA_MS;
    for (;;) {
      let health: string | undefined;
      try {
        health = (await client.getStatus()).daemon.health;
      } catch (error: unknown) {
        if (!isSimlockError(error) || !STARTING_FAILURE_CODES.has(error.code)) throw error;
      }
      if (health === "running") return client;
      if (health === "starting") {
        if (this.clock.now() >= giveUpAt) {
          await client.close().catch(() => undefined);
          const { daemonCommand } = await import("../ports/service/index.js");
          throw new SimlockError(
            "DAEMON_STARTUP_FAILED",
            "transport",
            `The daemon is still starting; check ${daemonCommand(this.role, "status")} or daemon.log`,
            {},
          );
        }
        await new Promise<void>((resolve) => this.clock.setTimer(50, resolve));
        continue;
      }
      await client.close().catch(() => undefined);
      throw await this.failedStart(launched);
    }
  }

  /** why: a daemon whose start failed is already stopping when it answers the startup probe; that refusal is the failed start, reported as the daemon's own error. */
  private async failStoppingStart(
    error: unknown,
    options: { readonly untilStarted?: boolean } | undefined,
    launched: LaunchedDaemon,
  ): Promise<void> {
    if (options?.untilStarted === true && (await isStoppingRefusal(error)))
      throw await this.failedStart(launched);
  }

  /** why: a daemon launched through a service manager has no child to exit, so the wait for its exit is short and the log is read either way; with neither, `unexplained` says what was seen. */
  private async failedStart(launched: LaunchedDaemon, unexplained?: string): Promise<Error> {
    const { SimlockError } = await import("../contract/errors/index.js");
    const exit = await Promise.race([
      launched.exited,
      new Promise<undefined>((resolve) =>
        this.clock.setTimer(EXIT_GRACE_MS, () => resolve(undefined)),
      ),
    ]);
    const output = await launched.readOutput().catch(() => "");
    const { loggedStartError, startErrorFrom } = await import("../ports/service/index.js");
    const message =
      exit === undefined && unexplained !== undefined
        ? (loggedStartError(output) ?? unexplained)
        : startErrorFrom(exit ?? { code: null, signal: null }, output, this.role);
    return new SimlockError("DAEMON_STARTUP_FAILED", "transport", message, {});
  }

  private async connectAfterExit(
    launched: LaunchedDaemon,
    exit: DaemonExit,
    resolveCredential: () => Promise<string | undefined>,
    options: LaunchOptions | undefined,
  ): Promise<SimlockAdminClient> {
    const output = await launched.readOutput().catch(() => "");
    try {
      return await this.attempt(resolveCredential, options?.signal && { signal: options.signal });
    } catch (error: unknown) {
      if (!(await isUnavailable(error))) throw error;
    }
    const { SimlockError } = await import("../contract/errors/index.js");
    const { startErrorFrom } = await import("../ports/service/index.js");
    throw new SimlockError(
      "DAEMON_STARTUP_FAILED",
      "transport",
      startErrorFrom(exit, output, this.role),
      {},
    );
  }

  /** why: a daemon whose start failed may close the connection before it answers anything, and its log holds the reason. */
  private async lostWhileStarting(
    options: { readonly untilStarted?: boolean } | undefined,
  ): Promise<Error> {
    const message =
      "The daemon closed its connection while starting, before answering the startup status probe";
    if (options?.untilStarted === true && this.launched !== undefined) {
      return this.failedStart(this.launched, message);
    }
    const { SimlockError } = await import("../contract/errors/index.js");
    return new SimlockError("DAEMON_STARTUP_FAILED", "transport", message, {});
  }

  private async finishConnection(
    connecting: Promise<SimlockAdminClient>,
    options?: LaunchOptions,
  ): Promise<SimlockAdminClient> {
    const { isSimlockError, SimlockError } = await import("../contract/errors/index.js");
    let client: SimlockAdminClient | undefined;
    let timer: ReturnType<Clock["setTimer"]> | undefined;
    let timedOut = false;
    try {
      client = await connecting;
      if (this.startupDeadline === undefined) return client;
      const remainingMs = Math.max(0, this.startupDeadline - this.clock.now());
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = this.clock.setTimer(remainingMs, () => {
          timedOut = true;
          reject(
            new SimlockError(
              "DAEMON_STARTUP_FAILED",
              "transport",
              "Timed out starting simlock daemon: the startup status probe was not answered",
              {},
            ),
          );
        });
      });
      await Promise.race([client.getStatus(), timeout]);
      this.startupDeadline = undefined;
      return client;
    } catch (error: unknown) {
      // why: a daemon that went silent after `hello` never ends its side, so awaiting the close
      // would hang the start this deadline bounds; other failures close against a live peer.
      if (timedOut) void client?.close().catch(() => undefined);
      else await client?.close();
      // why: the connection an abort closed looks like a daemon that is gone or fails to start, and neither may start or wait for one.
      await endIfAborted(options?.signal);
      if (
        this.startupDeadline !== undefined &&
        isSimlockError(error) &&
        error.code === "DAEMON_CONNECTION_LOST"
      ) {
        throw await this.lostWhileStarting(options);
      }
      throw error;
    } finally {
      if (timer !== undefined) this.clock.cancel(timer);
    }
  }
}

/** why: the code a connection has that the abort closed while its hello waited, so a caller meets one error however early it stopped. */
async function endIfAborted(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted !== true) return;
  const { SimlockError } = await import("../contract/errors/index.js");
  throw new SimlockError(
    "DAEMON_CONNECTION_LOST",
    "transport",
    "The command stopped connecting to the daemon",
    {},
  );
}

async function isStoppingRefusal(error: unknown): Promise<boolean> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  return isSimlockError(error) && error.code === "DAEMON_STOPPING";
}

/** why: the class lives in the link family, which this module must not load at CLI start;
 * the name check picks the candidate and `instanceof` against the real class proves it. */
async function isUnavailable(error: unknown): Promise<boolean> {
  if (!(error instanceof Error) || error.name !== "IpcError") return false;
  const { isEndpointAbsent } = await import("../ports/link/index.js");
  return isEndpointAbsent(error);
}

// why: the same module and driver sections the daemon loads its config with, so the CLI accepts and refuses the same keys.
async function configSections(): Promise<{
  readonly backends: readonly BackendDefinition[];
  readonly driverSections: readonly DriverConfigEntry[];
  readonly modules: readonly ModuleConfigEntry[];
}> {
  const [{ optionalModuleDescriptors }, { backendDefinitions, driverConfigEntries }] =
    await Promise.all([
      import("../module-registry/index.js"),
      import("../driver-registry/index.js"),
    ]);
  return {
    backends: backendDefinitions,
    driverSections: driverConfigEntries,
    modules: optionalModuleDescriptors.map(({ config, enabledByDefault, name }) => ({
      name,
      ...config,
      ...(enabledByDefault === undefined ? {} : { enabledByDefault }),
    })),
  };
}

async function readAdminTokenFile(
  filesystem: Filesystem,
  path: string,
): Promise<string | undefined> {
  try {
    if (!(await filesystem.exists(path))) return undefined;
    const contents = (await filesystem.readFile(path)).trim();
    return contents === "" ? undefined : contents;
  } catch {
    return undefined;
  }
}

/** why: the default parent watcher is the supervision family's Node adapter, which the CLI loads
 * only for a command that watches a parent; this stands in until a command actually watches a parent,
 * which only `lease` (through `termination.ts`) ever does. */
function lazyNodeParentWatch(): ParentWatch {
  let started: Promise<ParentWatch> | undefined;
  return {
    watch(pid: number, onExit: () => void): ParentWatchHandle {
      let stopped = false;
      let inner: ParentWatchHandle | undefined;
      started ??= import("../ports/supervision/index.js").then(
        ({ NodeParentWatch }) => new NodeParentWatch(),
      );
      // why: a failed load means no parent watch, never a crash: the lease keeps renewing and
      // ends only by signal or `simlock release` -- degraded, like a watch that misses its exit.
      void started.then(
        (watcher) => {
          if (stopped) return;
          inner = watcher.watch(pid, onExit);
        },
        () => undefined,
      );
      return {
        stop: () => {
          stopped = true;
          inner?.stop();
        },
      };
    },
  };
}

// why: each adapter loads on first use, so a command that never touches a TCP port loads none of them.
function tcpPorts(ports: CliEnvironmentPorts): Pick<CliEnvironment, "tcpListeners" | "tcpStreams"> {
  return {
    tcpListeners: ports.tcpListeners ?? {
      listen: async (port) => {
        const { NodeTcpListenerFactory } = await import("../ports/tcp/index.js");
        return new NodeTcpListenerFactory().listen(port);
      },
    },
    tcpStreams: ports.tcpStreams ?? {
      connect: async (port, timeoutMs) => {
        const { NodeTcpStreamConnector } = await import("../ports/tcp/index.js");
        return new NodeTcpStreamConnector().connect(port, timeoutMs);
      },
    },
  };
}

// why: the commands that may be the caller's adb, in the order they are tried: the one on the PATH, then the `platform-tools` of each SDK folder Simlock's own Android driver looks in.
function adbCandidatesFor(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform | undefined,
): readonly string[] {
  const windows = platform === "win32";
  const adb = windows ? "adb.exe" : "adb";
  const fallback = windows
    ? join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Android", "Sdk")
    : join(home, "Library", "Android", "sdk");
  const roots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, fallback].filter(
    (root): root is string => root !== undefined && root !== "",
  );
  return [adb, ...roots.map((root) => join(root, "platform-tools", adb))];
}

function hostToolPorts(
  ports: CliEnvironmentPorts,
  env: NodeJS.ProcessEnv,
): Pick<CliEnvironment, "adbCandidates" | "processRunner" | "usbCaptureProgram"> {
  return {
    adbCandidates: adbCandidatesFor(env, ports.homeDirectory, ports.hostPlatform),
    processRunner: ports.processRunner,
    usbCaptureProgram: ports.usbCaptureProgram,
  };
}

function updaterLookups(
  { daemonHome, filesystem, processRunner }: CliEnvironmentPorts,
  simlockHome: string,
): Pick<CliServiceAccess, "restart" | "updater"> {
  if (processRunner === undefined) return {};
  const load = async () => {
    const [updater, { NodeProcessSupervisor }] = await Promise.all([
      import("../updater/index.js"),
      import("../ports/supervision/index.js"),
    ]);
    const supervisor = new NodeProcessSupervisor({ platform: process.platform, processRunner });
    return { updater, supervisor };
  };
  return {
    restart: async () => {
      const { updater, supervisor } = await load();
      const { dataDirectory } = daemonHome;
      return updater.readRestart({ dataDirectory, filesystem, supervisor });
    },
    updater: async () => {
      const { updater, supervisor } = await load();
      const live = await updater.liveUpdater({ filesystem, supervisor, simlockHome });
      // why: ADR 0125 §10: a gateway's updater may also stop and start the worker, which makes it the worker's updater too.
      const taken = daemonHome.role === "worker" && live?.withWorker === true;
      return live?.role === daemonHome.role || taken ? live : undefined;
    },
  };
}

export function buildCliEnvironment(
  ports: CliEnvironmentPorts,
  env: NodeJS.ProcessEnv = process.env,
): CliEnvironment {
  const { clock, daemonHome, filesystem, ipc, launcher, systemStats } = ports;
  const { dataDirectory } = daemonHome;
  const configPath = join(dataDirectory, "config.json");
  const logPath = join(dataDirectory, "daemon.log");
  const adminTokenPath = join(dataDirectory, "admin.token");
  const requesterId = resolveRequesterId(env, String(process.pid));
  let lastConfigText: string | undefined;
  const checkConfig = async (): Promise<void> => {
    // why: the daemon refuses to boot on a config `loadConfig` rejects and only its log says so;
    // loading the same file before the launch puts the `ConfigError` on the CLI's stderr.
    const { loadConfig } = await import("../core/config/index.js");
    try {
      await loadConfig({
        configPath,
        filesystem,
        ...(await configSections()),
        role: daemonHome.role,
        systemStats,
      });
    } catch (error) {
      // why: a rejected config value is a wrong request (exit 2), as `config set` reports it.
      if (error instanceof ConfigError) throw new UsageError(error.message);
      throw error;
    }
  };

  const connect = async (
    connector: IpcConnector,
    resolveCredential: () => Promise<string | undefined>,
    signal?: AbortSignal,
  ): Promise<SimlockAdminClient> => {
    const { resolveDaemonSocketPath } = await import("../ports/service/index.js");
    await endIfAborted(signal);
    // why: Resolved here rather than once during construction, because it can throw: a
    // `SIMLOCK_HOME` whose socket path exceeds the platform limit is a `SocketPathTooLongError`.
    // Every consumer of this path is behind a command already inside `runCli`'s own try, where
    // that throw becomes the single structured error line the CLI reference promises instead of a
    // raw stack trace, and `simlock --help` (which needs no socket at all) never resolves it.
    const connection = await connector.connect(
      resolveDaemonSocketPath(dataDirectory, ports.hostPlatform),
    );
    // why: at the caller's limit the close starts without being awaited, so a daemon that took the connection and never said hello does not keep the process.
    signal?.addEventListener("abort", () => void connection.close().catch(() => undefined), {
      once: true,
    });
    // why: an abort before the listener was there fires nothing.
    if (signal?.aborted === true) void connection.close().catch(() => undefined);
    await endIfAborted(signal);
    // why: loaded once a daemon answered, so `config set` with no daemon running (an absent endpoint) loads no client.
    const { connectSimlockAdmin } = await import("../admin/index.js");
    const credential = await resolveCredential();
    // why: a hello on a connection that is closed already is never answered, nor told that it was lost.
    await endIfAborted(signal);
    return connectSimlockAdmin({
      connection,
      principal: requesterId,
      ...(credential === undefined ? {} : { credential }),
    });
  };

  const autoLaunch = new AutoLaunchAdminConnector(
    (resolveCredential, signal) => connect(ipc, resolveCredential, signal),
    clock,
    launcher,
    checkConfig,
    daemonHome.role,
  );

  const service = ports.service;
  return {
    clock,
    configPath,
    daemonHome,
    ...(service === undefined
      ? {}
      : {
          service: {
            manager: service.manager,
            platform: service.platform,
            user: service.user,
            checkConfig,
            home: service.home,
            nodeVersion: service.nodeVersion,
            fromNpx: isInNpxCache(service.mainPath),
            windowSettings: async () => {
              const [{ loadConfig }, { windowSettings }] = await Promise.all([
                import("../core/config/index.js"),
                import("../driver-registry/index.js"),
              ]);
              const config = await loadConfig({
                configPath,
                filesystem,
                ...(await configSections()),
                role: daemonHome.role,
                systemStats,
              });
              return windowSettings(config);
            },
            ...updaterLookups(ports, service.root),
            definition: async () => {
              const { serviceDefinition } = await import("../ports/service/index.js");
              return serviceDefinition({
                ...(service.manager === undefined ? {} : { manager: service.manager.manager }),
                role: daemonHome.role,
                root: service.root,
                dataDirectory,
                home: service.home,
                nodePath: service.nodePath,
                mainPath: service.mainPath,
                env: withoutNpm(env),
              });
            },
          },
        }),
    copy: ports.copy,
    requesterId,
    mcpRequesterId: resolveRequesterId(env, `mcp:${process.pid}`),
    requesterIsProcess: resolveRequesterId(env, "") === "",
    homeDirectory: ports.homeDirectory,
    workingDirectory: ports.workingDirectory,
    codexHome: ports.codexHome,
    hostPlatform: ports.hostPlatform,
    runTool: ports.runTool,
    filesystem,
    connectAdmin: (resolveCredential, options) => autoLaunch.connect(resolveCredential, options),
    connectExistingAdmin: (resolveCredential, options) =>
      connect(ipc, resolveCredential, options?.signal),
    isDaemonAbsent: isUnavailable,
    daemonEndpointPresent: async () => {
      const { isEndpointAbsent } = await import("../ports/link/index.js");
      const { isPipeEndpoint, resolveDaemonSocketPath } = await import("../ports/service/index.js");
      const endpoint = resolveDaemonSocketPath(dataDirectory, ports.hostPlatform);
      if (!isPipeEndpoint(endpoint)) return filesystem.exists(endpoint);
      // why: `stat` on a live named pipe throws `EBUSY`, so a pipe is present exactly when something answers it.
      try {
        await (await ipc.connect(endpoint)).close();
        return true;
      } catch (error: unknown) {
        return !isEndpointAbsent(error);
      }
    },
    ...(env.SIMLOCK_ADMIN_TOKEN === undefined
      ? {}
      : { adminTokenFromEnv: env.SIMLOCK_ADMIN_TOKEN }),
    readAdminTokenFile: () => readAdminTokenFile(filesystem, adminTokenPath),
    sleep: (milliseconds) => new Promise<void>((resolve) => clock.setTimer(milliseconds, resolve)),
    parentPid: ports.parentPid ?? process.ppid,
    parentWatch: ports.parentWatch ?? lazyNodeParentWatch(),
    readConfigFile: async () => {
      const { readConfigWithText } = await import("../core/config/index.js");
      const { file, text } = await readConfigWithText(filesystem, configPath);
      // why: the text is kept so the backup of the write that follows holds exactly what was read.
      lastConfigText = text;
      return file;
    },
    configMigrationEntries: async () => {
      const { driverSections, modules } = await configSections();
      return { driverSections, modules };
    },
    runPassthrough:
      ports.runPassthrough ??
      ((command) =>
        import("./passthrough.js").then(({ spawnPassthrough }) => spawnPassthrough(command))),
    readStdin: ports.readStdin ?? readPipedStdin,
    stdinLine: ports.stdinLine ?? lazyStdinLine(),
    webSocket: ports.webSocket ?? {
      connect: async (url, options) => {
        const { NodeWebSocketClientConnector } = await import("../ports/websocket/index.js");
        return new NodeWebSocketClientConnector().connect(url, options);
      },
    },
    httpJson: ports.httpJson ?? {
      get: async (url, token) => {
        const { FetchHttpJsonClient } = await import("../ports/http/index.js");
        return new FetchHttpJsonClient().get(url, token);
      },
    },
    httpStream: httpStreamOf(ports.httpStream),
    archive: ports.archive ?? lazyArchive(filesystem),
    ...tcpPorts(ports),
    ...hostToolPorts(ports, env),
    ...(env.SIMLOCK_BASELINE === undefined ? {} : { baselineFromEnv: env.SIMLOCK_BASELINE }),
    ...runFieldsFromEnv(env),
    ...farmFieldsFromEnv(env),
    writeConfigFile: async (contents, saved) => {
      const { DATA_DIRECTORY_MODE } = await import("../ports/service/index.js");
      const { saveConfigFile } = await import("../core/config/index.js");
      const { readPackageVersion } = await import("../ports/host/index.js");
      await filesystem.mkdirp(dataDirectory, { mode: DATA_DIRECTORY_MODE });
      return saveConfigFile(filesystem, {
        configPath,
        original: lastConfigText,
        file: contents,
        carried: saved?.carried ?? false,
        version: readPackageVersion(),
      });
    },
    validateConfig: async (merged, read) => {
      const { checkConfigFile } = await import("../core/config/index.js");
      checkConfigFile(
        merged,
        { ...(await configSections()), role: daemonHome.role, systemStats },
        read,
      );
    },
    readLogFile: async () => readLogFile(filesystem, logPath),
    followLogFile: async () => {
      const { followLog } = await import("./follow-log.js");
      return followLog({
        clock,
        filesystem,
        path: logPath,
        signals: ports.signals ?? process,
        write: (text: string) => (ports.stdout ?? process.stdout).write(text),
      });
    },
    readEventHistory: async (sinceTs) => {
      const { openHistoryReader } = await import("../history/index.js");
      const { filterSqliteExperimentalWarning, NodeSqliteOpener } =
        await import("../ports/storage/index.js");
      filterSqliteExperimentalWarning();
      return openHistoryReader({
        dataDirectory,
        filesystem,
        sqlite: new NodeSqliteOpener(),
      }).read({ sinceTs });
    },
    signals: ports.signals ?? process,
    stderr: ports.stderr ?? process.stderr,
    stdout: ports.stdout ?? process.stdout,
    stdoutBytes: bytesSinkOf(process.stdout, ports.stdout),
    stderrBytes: bytesSinkOf(process.stderr, ports.stderr),
    confirm: ports.confirm ?? confirmTerminal,
    terminal: ports.terminal,
  };
}

function lazyStdinLine(): StdinLine {
  const load = async () => new (await import("../ports/host/index.js")).NodeStdinLine();
  return {
    isTerminal: async () => (await load()).isTerminal(),
    read: async (maxBytes) => (await load()).read(maxBytes),
  };
}

async function confirmTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline/promises");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await prompt.question(question)).trim().toLowerCase() === "y";
  } finally {
    prompt.close();
  }
}

function farmFieldsFromEnv(env: NodeJS.ProcessEnv): {
  readonly tunnelUrl?: string;
  readonly tunnelToken?: string;
  readonly allowInsecureHttpFromEnv?: string;
} {
  return {
    ...(env.SIMLOCK_URL === undefined ? {} : { tunnelUrl: env.SIMLOCK_URL }),
    ...(env.SIMLOCK_TOKEN === undefined ? {} : { tunnelToken: env.SIMLOCK_TOKEN }),
    ...(env.SIMLOCK_ALLOW_INSECURE_HTTP === undefined
      ? {}
      : { allowInsecureHttpFromEnv: env.SIMLOCK_ALLOW_INSECURE_HTTP }),
  };
}

function runFieldsFromEnv(env: NodeJS.ProcessEnv): {
  readonly runFromEnv?: string;
  readonly githubRunFromEnv?: string;
} {
  const runId = env.GITHUB_RUN_ID;
  // why: GitHub Actions sets the same run id and attempt for every job of a workflow run; an unset or empty attempt is the first.
  const github =
    env.GITHUB_ACTIONS === "true" && runId !== undefined && runId !== ""
      ? { githubRunFromEnv: `${runId}-${env.GITHUB_RUN_ATTEMPT || "1"}` }
      : {};
  return { ...(env.SIMLOCK_RUN === undefined ? {} : { runFromEnv: env.SIMLOCK_RUN }), ...github };
}
