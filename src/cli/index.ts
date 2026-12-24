// why: this file imports no component for a value -- the command's modules load on a tree hit
// and the default environment builds only once a command runs -- so `--help` and a usage error
// are answered without loading the control plane (see `lazy-loading.test.ts`).
import { COMMANDS, resolveCommand, type CommandModule } from "./tree.js";
import { errorExitCode, UsageError, withHelpHint, writeError } from "./errors.js";
import type { DaemonFlag } from "../ports/service/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { INTERRUPTED_EXIT_CODE, InterruptedError } from "./interrupted.js";
import { startedByNpx, takeContinued, withoutNpm } from "./npx.js";
import type { TokenSource } from "./token-source.js";
import type { CliEnvironment, CopyAccess, Output, RemoteFarm } from "./types.js";

export type { CliEnvironment, CliEnvironmentPorts } from "./types.js";
/** why: re-exported, not re-implemented, so another edge enters the CLI through its index;
 * `environment.js` loads only the identity resolver and the CLI's own cheap helpers, measured
 * against the same fast path, so this costs `simlock --help` nothing. */
export { buildCliEnvironment } from "./environment.js";

const USAGE = `Usage: simlock <command> [options]

Commands:
  lease, release, status, list, catalog, cleanup, doctor, nuke, events, stats,
  update, daemon, config, token, whoami
  worker <list|drain|undrain|remove>
                              Inspect and manage the workers of a gateway; on a
                              single host, list shows the host itself
  alerts test <destination> [--json]
                              Send one sample message to a gateway's alert destination
  seed <ios|android> <model> [--os <version|range>] [--image-tag <tag>] [--json]
                              Make and settle a kind's seed before anyone leases it
  warm forget <ios|android> <model> [<os>] [--mode <slim|full>] [--image-tag <tag>] [--json]
                              Forget a kind the warm pool learned from a lease
  component install <ios|android> <version> [--worker <id>... | --all-workers]
                              Install a simulator runtime or system image
  component list [--platform <ios|android>]
                              List installed runtimes and system images
  component remove <ios|android> <version> [--dry-run] [--yes]
                              Remove a runtime or system image Simlock installed
  baseline save <name> --lease <id> [--note <text>]
                              Keep a held simulator or emulator as a named baseline; ends the lease
  baseline list [--json]      List the baselines on this worker
  baseline remove <name> [--yes]
                              Delete a baseline nobody uses
  device add --platform <ios|android> [--tags <a,b>] <id> [--json]
                              Enrol a physical device plugged into this host
  device tag <id> [<a,b>] [--json]
                              Replace an enrolled phone's tags; no names clears them
  device remove <id> [--json] Forget an enrolled physical device; the device is untouched
  device attached [--json]    List the phones plugged into this host that have no record
  device allow-camera [--json]
                              Ask macOS for the permission that streams an iPhone over USB
  rotate <orientation> [--lease <id>]
                              Turn the leased iOS simulator: portrait, portrait-upside-down,
                              landscape-left or landscape-right
  tunnel reverse <device-port>[:<caller-port>] [reverse ...] [--lease <id>] [--url <url>]
                              Reach this machine's ports from a leased Android device
  files put <file-or-folder> [--name <name>] [--lease <id>]
                              Upload a file to the lease's folder on its worker (needs --url)
  files get <name> [-o <file-or-folder>] [--lease <id>]
                              Download a file or folder from the lease's folder; a file goes to stdout without -o
  files push <name> --app <id> --to <dir> [--lease <id>]
                              Copy a file or folder of the lease's folder into an app's data container
  files pull <path> --app <id> [--name <name>] [--lease <id>]
                              Copy a file or folder of an app's data container into the lease's folder
  files list [--lease <id>]   List the files in the lease's folder
  files rm <name> [--lease <id>]
                              Delete a file from the lease's folder
  simctl <args...>            Run xcrun simctl against Simlock's iOS device set
  adb <args...>               Run adb against Simlock's adb server
  mcp                         Start the stdio MCP server
  instructions [--json]       Print the rules an agent must follow, for its prompt
  setup                       Set up Simlock on this machine, asking as it goes
  setup --as <gateway|gateway+worker> [--public-url <https-url>]
        [--new-operator-token <label>] [--new-join-token <label>] [--start-at-login]
        [--install <platform>:<version>]...
                              Set up a gateway, alone or with this machine as its worker
  setup --as worker [--join <url> --join-token-file <path> [--label <name>]]
        [--install <platform>:<version>]... [--start-at-login | --start-at-boot]
        [--user | --project] [--json]
                              The same with no questions, for a script. With npx, add
                              --install-cli to install Simlock first
  setup [--user | --project] [--tool <claude-code|codex>] [--mcp | --no-mcp] [--json]
                              Install the Simlock skill into Claude Code and Codex
Run 'simlock <command> --help' for command usage.
Run 'simlock --version' (or -v) to print the installed version.

Pass --token-file <path> anywhere on the command line to read the credential a command
sends from a file, or --token - to read it from the first line of stdin. --token <secret>
works too, but other users of this machine can see it in the process list. The CLI
reference lists the default resolution order.

Pass --url <url> anywhere on the command line (or set SIMLOCK_URL and SIMLOCK_TOKEN) to run
the command on a remote worker or gateway instead of this machine's daemon.

Pass --allow-insecure-http anywhere on the command line (or set SIMLOCK_ALLOW_INSECURE_HTTP=1) to let --url or SIMLOCK_URL use plain http to a host that is not this machine; the token is then sent unencrypted.

Pass --gateway anywhere on the command line to reach this machine's gateway in place of its worker.
Pass --local anywhere on the command line to reach this machine's worker even when only a gateway has run here.`;

function isInsecureHttpFlag(arg: string): boolean {
  if (arg === "--allow-insecure-http") return true;
  if (arg.startsWith("--allow-insecure-http=")) {
    throw new UsageError("--allow-insecure-http takes no value");
  }
  return false;
}

function daemonFlagNamed(arg: string): "gateway" | "local" | undefined {
  for (const name of ["gateway", "local"] as const) {
    if (arg === `--${name}`) return name;
    if (arg.startsWith(`--${name}=`)) throw new UsageError(`--${name} takes no value`);
  }
  return undefined;
}

// why: `--name value` and `--name=value` are one flag; `next` is the index of the argument after it.
function takeValueFlag(
  argv: readonly string[],
  index: number,
  name: string,
): { readonly value: string; readonly next: number } | undefined {
  const arg = argv[index] as string;
  if (arg === `--${name}`) {
    const value = argv[index + 1];
    if (value === undefined) throw new UsageError(`--${name} requires a value`);
    return { next: index + 2, value };
  }
  if (arg.startsWith(`--${name}=`)) return { next: index + 1, value: arg.slice(name.length + 3) };
  return undefined;
}

type ValueFlag = "token" | "token-file" | "url";

function takeNamedValueFlag(
  argv: readonly string[],
  index: number,
): { readonly name: ValueFlag; readonly value: string; readonly next: number } | undefined {
  for (const name of ["token", "token-file", "url"] as const) {
    const flag = takeValueFlag(argv, index, name);
    if (flag !== undefined) return { name, ...flag };
  }
  return undefined;
}

function tokenFlagOf(
  values: Readonly<Partial<Record<ValueFlag, string>>>,
): string | TokenSource | undefined {
  const { token, "token-file": path } = values;
  if (token !== undefined && path !== undefined) {
    throw new UsageError("--token and --token-file cannot be used together");
  }
  if (path === "") throw new UsageError("--token-file requires a value");
  if (path !== undefined) return { kind: "file", path };
  if (token === "-") return { kind: "stdin" };
  return token;
}

function extractGlobalFlags(argv: readonly string[]): {
  readonly tokenFlag: string | TokenSource | undefined;
  readonly url: string | undefined;
  readonly daemonFlag: DaemonFlag;
  readonly allowInsecureHttp: boolean;
  readonly rest: string[];
} {
  const rest: string[] = [];
  const values: Partial<Record<ValueFlag, string>> = {};
  let daemonFlag: DaemonFlag;
  let allowInsecureHttp = false;
  let index = 0;
  while (index < argv.length) {
    const taken = takeNamedValueFlag(argv, index);
    if (taken !== undefined) {
      values[taken.name] = taken.value;
      index = taken.next;
      continue;
    }
    if (isInsecureHttpFlag(argv[index] as string)) {
      allowInsecureHttp = true;
      index++;
      continue;
    }
    const named = daemonFlagNamed(argv[index] as string);
    if (named === undefined) rest.push(argv[index] as string);
    else if (daemonFlag !== undefined && daemonFlag !== named) {
      throw new UsageError("--gateway and --local cannot be used together");
    } else daemonFlag = named;
    index++;
  }
  if (values.url !== undefined && daemonFlag !== undefined) {
    throw new UsageError("--url cannot be used with --local or --gateway");
  }
  return { allowInsecureHttp, daemonFlag, rest, tokenFlag: tokenFlagOf(values), url: values.url };
}

/** why: each part loads when `setup` asks for it, so no other command pays for it. */
function copyAccess(packageRoot: string, homeDirectory: string): CopyAccess {
  // why: taken before the environment is copied, so nothing this command starts has it.
  const continued = takeContinued(process.env);
  const env = withoutNpm(process.env);
  const viaNpx = startedByNpx(process.env, packageRoot);
  return {
    packageRoot,
    version: async () => (await import("../ports/host/index.js")).readPackageVersion(),
    npm: async () => {
      const [{ NodeNpmCli }, { NodeFilesystem }, { NodeProcessRunner }] = await Promise.all([
        import("../ports/service/index.js"),
        import("../ports/filesystem/index.js"),
        import("../ports/process/index.js"),
      ]);
      const runner = new NodeProcessRunner();
      // why: the data directory may not be there yet, and looking must not make it.
      return new NodeNpmCli({
        runner,
        filesystem: new NodeFilesystem({ processRunner: runner }),
        dataDirectory: homeDirectory,
        env,
      });
    },
    viaNpx,
    workerEnv: viaNpx ? env : undefined,
    continued,
    path: env.PATH ?? env.Path ?? "",
    pathExtensions: env.PATHEXT,
    run: async (root, args, options) => {
      const { runCopy } = await import("./passthrough.js");
      return runCopy(root, args, { ...options, env });
    },
  };
}

/** why: the ports families are loaded here, not statically, so `simlock --help` answers without
 * touching it; only a real command builds an environment. A `SIMLOCK_HOME` whose socket path
 * exceeds the platform limit throws `SocketPathTooLongError`, and this runs inside `runCli`'s
 * try, where that throw becomes the single structured error line the CLI reference promises instead
 * of a raw stack trace. */
async function buildDefaultEnvironment(flag: DaemonFlag): Promise<CliEnvironment> {
  const [
    { join, dirname },
    { fileURLToPath },
    { SystemClock },
    { NodeFilesystem },
    { NodeIpcTransport },
    { NodeProcessRunner },
    { launcherFor, productionServiceManager, resolveDaemonHome, resolveSimlockHome },
    { NodeSystemStats },
    { buildCliEnvironment },
    { NodeTerminal },
    { homedir, userInfo },
  ] = await Promise.all([
    import("node:path"),
    import("node:url"),
    import("../ports/clock/index.js"),
    import("../ports/filesystem/index.js"),
    import("../ports/link/index.js"),
    import("../ports/process/index.js"),
    import("../ports/service/index.js"),
    import("../ports/stats/index.js"),
    import("./environment.js"),
    import("../ports/host/index.js"),
    import("node:os"),
  ]);
  const root = resolveSimlockHome(process.env);
  const filesystem = new NodeFilesystem({ processRunner: new NodeProcessRunner() });
  const daemonHome = await resolveDaemonHome({ root, flag, filesystem });
  const here = dirname(fileURLToPath(import.meta.url));
  const mainPath = join(here, "../daemon/main.js");
  const serviceManager = productionServiceManager(process.platform, {
    runner: new NodeProcessRunner(),
    filesystem,
    uid: process.getuid?.() ?? 0,
    clock: new SystemClock(),
  });
  const copy = copyAccess(join(here, "../.."), homedir());
  const environment = buildCliEnvironment(
    {
      filesystem,
      clock: new SystemClock(),
      systemStats: new NodeSystemStats(),
      ipc: new NodeIpcTransport(),
      launcher: launcherFor({
        role: daemonHome.role,
        root,
        dataDirectory: daemonHome.dataDirectory,
        mainPath,
        serviceManager,
        notify: (line) => process.stderr.write(`${line}\n`),
        ...(copy.workerEnv === undefined ? {} : { env: copy.workerEnv }),
      }),
      daemonHome,
      copy,
      homeDirectory: homedir(),
      workingDirectory: process.cwd(),
      codexHome: process.env.CODEX_HOME,
      hostPlatform: process.platform,
      terminal: new NodeTerminal(),
      processRunner: new NodeProcessRunner(),
      usbCaptureProgram: join(here, "../bin/simlock-usb-capture"),
      runTool: async (bin, args, options) => {
        const { toolRunner } = await import("../instructions/index.js");
        return toolRunner(new NodeProcessRunner())(bin, args, options);
      },
      service: {
        manager: serviceManager,
        platform: process.platform,
        home: homedir(),
        user: () => userInfo().username,
        root,
        nodePath: process.execPath,
        nodeVersion: process.versions.node,
        mainPath,
      },
    },
    process.env,
  );
  return {
    ...environment,
    daemonOf: (role) => buildDefaultEnvironment(role === "gateway" ? "gateway" : "local"),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

function isHelp(value: string | undefined): boolean {
  return value === "--help" || value === "-h";
}

// why: `adb` and `simctl` have no help of their own and hand every argument to the tool, so a `-h` after them is never a help request.
function asksForHelp(path: readonly string[], rest: readonly string[]): boolean {
  return path[0] !== "adb" && path[0] !== "simctl" && rest.some(isHelp);
}

// why: loaded only for a flag that reads something. A request for help sends no token, so it waits for none; past a `--` a `-h` is a name, never help.
async function readToken(
  flag: string | TokenSource | undefined,
  environment: CliEnvironment,
  command: {
    readonly module: CommandModule;
    readonly path: readonly string[];
    readonly rest: readonly string[];
  },
): Promise<string | undefined> {
  if (flag === undefined || typeof flag === "string") return flag;
  const { module, path, rest } = command;
  const end = rest.indexOf("--");
  if (asksForHelp(path, end === -1 ? rest : rest.slice(0, end))) return undefined;
  const { tokenOf } = await import("./token-source.js");
  return tokenOf(flag, environment, module.stdinReader?.(rest, path));
}

const GATEWAY_EXEMPT_PATHS: readonly (readonly string[])[] = [
  ["daemon", "start"],
  ["daemon", "install"],
  ["daemon", "uninstall"],
  ["daemon", "stop"],
  ["daemon", "restart"],
  ["daemon", "status"],
  ["config", "set"],
  ["mcp"],
  ["instructions"],
  ["setup"],
];

// why: these commands act on the machine they run on (ADR 0081 §3), so with a farm's URL they have no machine to act on and stop before any connect.
const REMOTE_REFUSED_PATHS: readonly (readonly string[])[] = [
  ["daemon", "start"],
  ["daemon", "stop"],
  ["daemon", "restart"],
  ["daemon", "status"],
  ["daemon", "logs"],
  ["daemon", "install"],
  ["daemon", "uninstall"],
  ["config", "set"],
  ["device", "allow-camera"],
  ["setup"],
];

function refuseInRemoteMode(path: readonly string[], rest: readonly string[]): void {
  if (!REMOTE_REFUSED_PATHS.some((refused) => refused.join(" ") === path.join(" "))) return;
  if (rest.some(isHelp)) return;
  throw new UsageError(
    `\`simlock ${path.join(" ")}\` acts on this machine; it does not run with --url or SIMLOCK_URL. Run it on the daemon's machine, or unset SIMLOCK_URL.`,
  );
}

const GATEWAY_ALSO_HERE_HINT =
  "A gateway also runs on this machine: run the command again with --gateway.";

async function gatewayHintFor(
  environment: CliEnvironment | undefined,
  daemonFlag: DaemonFlag,
  remote: RemoteFarm | undefined,
  error: unknown,
): Promise<string | undefined> {
  // why: in remote mode the refusal came from the farm, so a gateway on this machine is not the one to run the command again on.
  if (environment === undefined || daemonFlag === "gateway" || remote !== undefined) {
    return undefined;
  }
  if (environment.daemonHome.role !== "worker" || !environment.daemonHome.gatewayPresent) {
    return undefined;
  }
  const { isSimlockError } = await import("../contract/errors/index.js");
  return isSimlockError(error) && error.code === "UNSUPPORTED_IN_WORKER_MODE"
    ? GATEWAY_ALSO_HERE_HINT
    : undefined;
}

async function refuseWhenNoGateway(
  environment: CliEnvironment,
  path: readonly string[],
  rest: readonly string[],
): Promise<void> {
  if (environment.daemonHome.gatewayPresent) return;
  if (GATEWAY_EXEMPT_PATHS.some((exempt) => exempt.join(" ") === path.join(" "))) return;
  if (asksForHelp(path, rest)) return;
  const { gatewayNotPresentError } = await import("../contract/errors/index.js");
  throw gatewayNotPresentError();
}

// why: the version and the usage need no command and no environment.
async function answersAlone(rest: readonly string[], stdout: Output): Promise<boolean> {
  if (rest[0] === "--version" || rest[0] === "-v") {
    // why: loaded here, not statically, so only this request pays for the host family, as a real command does.
    const { readPackageVersion } = await import("../ports/host/index.js");
    stdout.write(`${readPackageVersion()}\n`);
    return true;
  }
  if (rest.length > 0 && !isHelp(rest[0])) return false;
  stdout.write(`${USAGE}\n`);
  return true;
}

/** why: a stop that was asked for is no error, but what failed before it is said. */
function stopped(write: (value: string) => unknown, { cause }: InterruptedError): number {
  const notice = cause === undefined ? "Stopped." : `Stopped. ${errorMessage(cause)}`;
  write(`${JSON.stringify({ notice })}\n`);
  return INTERRUPTED_EXIT_CODE;
}

/** why: `npx simlock` is how a machine without Simlock starts, so in a terminal it opens setup. An installed `simlock` keeps its usage text, also when an npm script or a program that npx started calls it. */
async function opensSetup(
  argv: readonly string[],
  environment: CliEnvironment | undefined,
): Promise<CliEnvironment | undefined> {
  if (argv.length > 0) return undefined;
  const viaNpx =
    environment === undefined
      ? startedByNpx(process.env, import.meta.url)
      : environment.copy?.viaNpx === true;
  if (!viaNpx) return undefined;
  const resolved = environment ?? (await buildDefaultEnvironment(undefined));
  return resolved.terminal?.isInteractive() === true ? resolved : undefined;
}

export async function runCli(
  given: readonly string[],
  environment?: CliEnvironment,
): Promise<number> {
  let resolved = environment;
  let flag: DaemonFlag;
  let remote: RemoteFarm | undefined;
  try {
    const forSetup = await opensSetup(given, environment);
    const argv = forSetup === undefined ? given : ["setup"];
    const {
      allowInsecureHttp,
      tokenFlag,
      url: urlFlag,
      daemonFlag,
      rest,
    } = extractGlobalFlags(argv);
    flag = daemonFlag;
    if (await answersAlone(rest, environment?.stdout ?? process.stdout)) return 0;
    const command = await resolveCommand(COMMANDS, rest);
    if (command === undefined)
      throw new UsageError(withHelpHint(`Unknown command: ${String(rest[0])}`));
    resolved = environment ?? forSetup ?? (await buildDefaultEnvironment(daemonFlag));
    if (daemonFlag === "gateway") await refuseWhenNoGateway(resolved, command.path, command.rest);
    const url = urlFlag ?? nonEmpty(resolved.tunnelUrl);
    const isRemote = url !== undefined && daemonFlag === undefined;
    if (isRemote) refuseInRemoteMode(command.path, command.rest);
    const token = await readToken(tokenFlag, resolved, command);
    const insecure = {
      allowInsecureHttpFlag: allowInsecureHttp,
      allowInsecureHttpVariable: resolved.allowInsecureHttpFromEnv,
    };
    // why: remote mode is the URL without an explicit `--local` or `--gateway`, which beats a `SIMLOCK_URL` left over in the shell.
    if (isRemote) remote = { ...insecure, token: token ?? resolved.tunnelToken, url };
    return await command.module.run(command.rest, {
      argv,
      path: command.path,
      environment: remote === undefined ? resolved : { ...resolved, remote },
      token,
      url,
      urlFlag,
      daemonFlag,
      ...insecure,
    });
  } catch (error: unknown) {
    const write = (value: string) => (environment?.stderr ?? process.stderr).write(value);
    if (error instanceof InterruptedError) return stopped(write, error);
    await writeError(write, error, await gatewayHintFor(resolved, flag, remote, error));
    return await errorExitCode(error);
  }
}
