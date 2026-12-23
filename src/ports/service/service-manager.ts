import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, posix } from "node:path";

import type { Clock } from "../clock/index.js";
import type { Filesystem } from "../filesystem/index.js";
import { DAEMON_STARTUP_TIMEOUT_MS } from "./daemon-launcher.js";
import {
  copyApp,
  isPackagedApp,
  LAUNCHER_BUNDLE_ID,
  launcherPaths,
  type LauncherPaths,
  packageHasLauncher,
  readServiceFile,
  writeServiceFile,
} from "./launcher-files.js";
import { DATA_DIRECTORY_MODE, type DaemonRole, resolveDaemonSocketPath } from "./paths.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { restoring, type ServiceBackup, ServiceFailedError } from "./service-restore.js";
import { savedInPlist, savedInTask, savedInUnit, type SavedDaemon } from "./saved-daemon.js";
import { errorMessage } from "../../shared/error-message/index.js";
export type ServiceManagerName = "launchd" | "systemd" | "task-scheduler";

/** why: ADR 0134 §1 and §5: `atBoot` marks a macOS worker's LaunchDaemon; it goes by a name of its own, which `name` carries. */
export type ServiceState =
  | { readonly state: "not-installed" }
  | {
      readonly state: "installed" | "not-loaded";
      readonly path: string;
      readonly name?: string;
      readonly atBoot?: true;
    }
  | {
      readonly state: "broken";
      readonly path: string;
      readonly missing: readonly string[];
      readonly name?: string;
      readonly atBoot?: true;
    };
export interface ServiceDefinition {
  readonly role: DaemonRole;
  readonly name: string;
  readonly path: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly logPath: string;
}

/** why: ADR 0134 §1: the account a LaunchDaemon runs as, so the daemon has the worker's home and not root's. */
export interface AtBootAccount {
  readonly user: string;
  readonly home: string;
}

/** why: ADR 0134 §1: the name and path install wrote, which for a LaunchDaemon are not the definition's. */
export interface InstalledService {
  readonly name: string;
  readonly path: string;
}

/**
 * why: `sudo` asks on the terminal, and only the caller knows whether someone may answer there.
 * `"held"` never asks: it takes the approval `sudo -n` finds, or refuses. A function gets the one
 * step that may ask, so a caller that reads keys can let go of the terminal around it.
 */
export type SudoApproval = "held" | ((ask: () => Promise<void>) => Promise<void>);

export interface SudoOptions {
  readonly approval?: SudoApproval;
}

export interface ServiceInstallOptions extends SudoOptions {
  readonly atBoot?: AtBootAccount;
}

/** why: `refused` says why this machine cannot give that start now. */
export interface StartChoice {
  readonly refused?: string;
}

/** why: `atBoot` is absent where no such service exists: Linux, Windows and a gateway. */
export interface StartChoices {
  readonly atLogin: StartChoice;
  readonly atBoot?: StartChoice;
}

export interface ServiceDefinitionInput {
  readonly manager?: ServiceManagerName;
  readonly role: DaemonRole;
  readonly root: string;
  readonly dataDirectory: string;
  readonly home: string;
  readonly nodePath: string;
  readonly mainPath: string;
  readonly env: NodeJS.ProcessEnv;
}

const SAVED_VARIABLES = [
  "SIMLOCK_DRIVERS_MODULE",
  "PATH",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "ANDROID_AVD_HOME",
  "ANDROID_USER_HOME",
  "ANDROID_PREFS_ROOT",
  "ANDROID_SDK_HOME",
  "JAVA_HOME",
  "DEVELOPER_DIR",
] as const;

/** why: ADR 0134 §1: all users share launchd's system domain, so the LaunchDaemon's name carries the uid of the one it runs as. */
function atBootService(
  name: string,
  uid: number,
): { readonly name: string; readonly path: string } {
  const bootName = `${name}.u${String(uid)}`;
  return { name: bootName, path: posix.join("/Library/LaunchDaemons", `${bootName}.plist`) };
}

function homeHash(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 6);
}

function unitDirectory(input: ServiceDefinitionInput): string {
  const configured = input.env.XDG_CONFIG_HOME;
  const config =
    configured !== undefined && isAbsolute(configured) ? configured : join(input.home, ".config");
  return join(config, "systemd", "user");
}

function servicePath(
  manager: ServiceManagerName,
  input: ServiceDefinitionInput,
  name: string,
): string {
  if (manager === "task-scheduler") return `\\${name}`;
  if (manager === "systemd") return join(unitDirectory(input), `${name}.service`);
  return join(input.home, "Library", "LaunchAgents", `${name}.plist`);
}

export function serviceDefinition(input: ServiceDefinitionInput): ServiceDefinition {
  const environment: Record<string, string> = { SIMLOCK_HOME: input.root };
  for (const variable of SAVED_VARIABLES) {
    const value = input.env[variable];
    if (value !== undefined) environment[variable] = value;
  }
  const manager = input.manager ?? "launchd";
  const base = `com.callstack.simlock.${input.role}`;
  const name =
    input.root === join(input.home, ".simlock") ? base : `${base}.${homeHash(input.root)}`;
  return {
    role: input.role,
    name,
    path: servicePath(manager, input, name),
    command: input.nodePath,
    args: [
      manager === "task-scheduler"
        ? join(dirname(input.mainPath), "service-main.js")
        : input.mainPath,
      ...(input.role === "gateway" ? ["--gateway"] : []),
    ],
    environment,
    logPath: join(input.dataDirectory, "daemon.log"),
  };
}

export interface ServiceManager {
  readonly manager: ServiceManagerName;
  state(definition: ServiceDefinition): Promise<ServiceState>;
  /** why: ADR 0134 §3: read from which service file is there, not from what it says, so an install can replace a file nothing can read. */
  isAtBoot(definition: ServiceDefinition): Promise<boolean>;
  /** why: #2788, ADR 0138 §9: the Node the installed service runs, read with the worker stopped; `undefined` when the file, the program or its answer cannot be read, so a check that cannot run never fails a status. */
  nodeVersion(definition: ServiceDefinition): Promise<string | undefined>;
  /** why: what the installed service starts and the variables it gives, so a rewrite keeps what it does not mean to change; `undefined` when none is installed or its file cannot be read. */
  saved(definition: ServiceDefinition): Promise<SavedDaemon | undefined>;
  /** why: read before a change, so `restoring` can undo one that failed; it asks for no password. */
  backup(definition: ServiceDefinition): Promise<ServiceBackup>;
  /** why: asked before a person chooses, so it asks for no password and changes nothing. */
  startChoices(definition: ServiceDefinition): Promise<StartChoices>;
  /** why: ADR 0134 §2 and §7: on macOS a declined `sudo` and a missing login session refuse here, before the caller stops the daemon. What a load itself refuses shows only later. */
  prepare(
    definition: ServiceDefinition,
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ): Promise<void>;
  install(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService>;
  uninstall(definition: ServiceDefinition, options?: SudoOptions): Promise<void>;
  start(definition: ServiceDefinition): Promise<void>;
}

export interface FakeServiceManagerOptions {
  readonly manager?: ServiceManagerName;
  readonly state?: ServiceState;
  readonly nodeVersion?: string;
  readonly saved?: SavedDaemon;
  readonly choices?: StartChoices;
  readonly onPrepare?: (
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ) => Promise<void> | void;
  readonly onInstall?: (definition: ServiceDefinition) => Promise<void> | void;
  readonly onStart?: (definition: ServiceDefinition) => Promise<void> | void;
  readonly onRestore?: () => Promise<void> | void;
}

export class FakeServiceManager implements ServiceManager {
  readonly manager: ServiceManagerName;
  readonly installs: ServiceDefinition[] = [];
  readonly installOptions: (ServiceInstallOptions | undefined)[] = [];
  readonly uninstalls: ServiceDefinition[] = [];
  readonly starts: ServiceDefinition[] = [];
  current: ServiceState;
  #written: SavedDaemon | undefined;

  constructor(private readonly options: FakeServiceManagerOptions = {}) {
    this.manager = options.manager ?? "launchd";
    this.#written = options.saved;
    this.current = options.state ?? { state: "not-installed" };
  }

  async state(): Promise<ServiceState> {
    return this.current;
  }

  async isAtBoot(): Promise<boolean> {
    return "atBoot" in this.current && this.current.atBoot === true;
  }

  async nodeVersion(): Promise<string | undefined> {
    return this.current.state === "not-installed" ? undefined : this.options.nodeVersion;
  }

  async saved(): Promise<SavedDaemon | undefined> {
    return this.current.state === "not-installed" ? undefined : this.#written;
  }

  async backup(): Promise<ServiceBackup> {
    const [current, written] = [this.current, this.#written];
    return {
      kind: current.state === "not-installed" ? "none" : (await this.isAtBoot()) ? "boot" : "login",
      restore: async () => {
        await this.options.onRestore?.();
        this.current = current;
        this.#written = written;
      },
    };
  }

  async startChoices(): Promise<StartChoices> {
    return this.options.choices ?? { atLogin: {} };
  }

  async prepare(
    _definition: ServiceDefinition,
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ): Promise<void> {
    await this.options.onPrepare?.(change, options);
  }

  async install(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService> {
    this.installs.push(definition);
    this.#written = definition;
    this.installOptions.push(options);
    this.current =
      options?.atBoot === undefined
        ? { state: "installed", path: definition.path }
        : { state: "installed", ...atBootService(definition.name, 501), atBoot: true };
    await this.options.onInstall?.(definition);
    return options?.atBoot === undefined
      ? { name: definition.name, path: definition.path }
      : atBootService(definition.name, 501);
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    this.uninstalls.push(definition);
    this.current = { state: "not-installed" };
  }

  async start(definition: ServiceDefinition): Promise<void> {
    this.starts.push(definition);
    await this.options.onStart?.(definition);
  }
}

interface ServiceJob {
  readonly domain: string;
  readonly name: string;
  readonly path: string;
  readonly plist: string | undefined;
  readonly loaded: boolean;
}

export interface LaunchdServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly uid: number;
  readonly clock: Clock;
}

const LAUNCHCTL_TIMEOUT_MS = 10_000;
const STOP_LIMIT_SECONDS = 300;
// why: longer than the launcher's own limit and the 10 s it gives a Node it killed; launchd would otherwise kill the launcher first and leave a hung Node.
const LAUNCHER_STOP_LIMIT_SECONDS = STOP_LIMIT_SECONDS + 30;
const LAUNCHD_POLL_MS = 100;
const ENV_PROGRAM = "/usr/bin/env";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
// why: ADR 0134 §2: absolute, because sudo on macOS looks a bare name up in the user's PATH, and a program put there would run as root.
const ROOT_PROGRAMS = {
  install: "/usr/bin/install",
  launchctl: "/bin/launchctl",
  rm: "/bin/rm",
  tee: "/usr/bin/tee",
  true: "/usr/bin/true",
} as const;

function xmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

interface PlistAccount extends AtBootAccount {
  readonly group: string;
}

interface PlistProgram {
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly stopLimitSeconds: number;
  /** why: ADR 0138 §1: what links the service to Simlock.app, so that Login Items groups it there. */
  readonly bundleId?: string;
}

/** why: ADR 0138 §1 and §2: the plist names the launcher alone and nothing of Node, so a new Node changes no file that belongs to root. */
function launcherProgram({ program }: LauncherPaths): PlistProgram {
  return {
    args: [program],
    environment: {},
    stopLimitSeconds: LAUNCHER_STOP_LIMIT_SECONDS,
    bundleId: LAUNCHER_BUNDLE_ID,
  };
}

/** why: ADR 0138 §7: what a package without the launcher installs (ADR 0112). */
function envProgram(definition: ServiceDefinition): PlistProgram {
  // why: `env` reads an argument holding `=` as a variable to set, not as the program, so such a Node path runs directly.
  const prefix = definition.command.includes("=") ? [] : [ENV_PROGRAM];
  return {
    args: [...prefix, definition.command, ...definition.args],
    environment: definition.environment,
    stopLimitSeconds: STOP_LIMIT_SECONDS,
  };
}

function plistFor(
  definition: ServiceDefinition,
  program: PlistProgram,
  account?: PlistAccount,
): string {
  const strings = (values: readonly string[]): string =>
    values.map((value) => `    <string>${xmlText(value)}</string>`).join("\n");
  const environment =
    account === undefined
      ? program.environment
      : { ...program.environment, HOME: account.home, USER: account.user };
  const variables = Object.entries(environment)
    .map(([key, value]) => `    <key>${xmlText(key)}</key>\n    <string>${xmlText(value)}</string>`)
    .join("\n");
  // why: ADR 0134 §1: a LaunchDaemon without these would run the daemon as root.
  const runAs =
    account === undefined
      ? ""
      : `  <key>UserName</key>\n  <string>${xmlText(account.user)}</string>\n  <key>GroupName</key>\n  <string>${xmlText(account.group)}</string>\n`;
  const environmentKey =
    variables === ""
      ? ""
      : `  <key>EnvironmentVariables</key>\n  <dict>\n${variables}\n  </dict>\n`;
  const bundle =
    program.bundleId === undefined
      ? ""
      : `  <key>AssociatedBundleIdentifiers</key>\n  <string>${xmlText(program.bundleId)}</string>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlText(definition.name)}</string>
${runAs}${bundle}  <key>ProgramArguments</key>
  <array>
${strings(program.args)}
  </array>
${environmentKey}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>${String(program.stopLimitSeconds)}</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlText(definition.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlText(definition.logPath)}</string>
</dict>
</plist>
`;
}

function savedPaths(json: string): readonly string[] {
  const parsed = JSON.parse(json) as { ProgramArguments?: unknown };
  const args = Array.isArray(parsed.ProgramArguments) ? (parsed.ProgramArguments as unknown[]) : [];
  const paths = args[0] === ENV_PROGRAM ? args.slice(1, 3) : args.slice(0, 2);
  return paths.filter((value): value is string => typeof value === "string");
}

/** why: what an installed service needs on disk; `missing` holds what is already known to be unusable. */
interface SavedService {
  readonly node: string | undefined;
  readonly paths: readonly string[];
  readonly missing: readonly string[];
}

/** why: `args` starts with the absolute `main.js` path. */
function mainOf(definition: ServiceDefinition): string {
  return definition.args[0] ?? "";
}

// why: one tab, because `launchctl print` indents the pids of what a job talks to deeper than the job's own.
const JOB_PID_PATTERN = /^\tpid = (\d+)$/m;
/** why: `EINPROGRESS`: launchd took the request and the job has not ended yet. */
const BOOTOUT_IN_PROGRESS = 36;
const NODE_VERSION_PATTERN = /^v(\d+\.\d+\.\d+)\s*$/;
const NODE_VERSION_TIMEOUT_MS = 5_000;

function failure(command: string, args: readonly string[], result: ProcessResult): never {
  const commandLine = [command, ...args].join(" ");
  const reason = result.stderr.split("\n")[0] ?? "";
  throw new ServiceFailedError(`${commandLine} failed: ${reason}`);
}

function isExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

async function ensureLog(filesystem: Filesystem, logPath: string): Promise<void> {
  // why: the log lives in the data directory, which a first install on a fresh machine creates.
  await filesystem.mkdirp(dirname(logPath), { mode: DATA_DIRECTORY_MODE });
  try {
    await filesystem.writeFileExclusive(logPath, "", { mode: 0o600 });
  } catch (error: unknown) {
    if (!isExistsError(error)) throw error;
  }
}

const SUDO_PROMPT_TIMEOUT_MS = 120_000;
const SYSTEM_DOMAIN = "system";

export class LaunchdServiceManager implements ServiceManager {
  readonly manager = "launchd";

  constructor(private readonly options: LaunchdServiceManagerOptions) {}

  private domain(): string {
    return `gui/${String(this.options.uid)}`;
  }

  private async run(
    command: string,
    args: readonly string[],
    options: {
      readonly timeoutMs?: number;
      readonly keepsTerminal?: true;
      readonly input?: string;
    } = {},
  ): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs ?? LAUNCHCTL_TIMEOUT_MS;
    const result = await this.options.runner.run(command, args, { ...options, timeoutMs });
    if (result.code === null) {
      const seconds = String(timeoutMs / 1000);
      throw new ServiceFailedError(
        `${[command, ...args].join(" ")} did not finish within ${seconds} s`,
      );
    }
    return result;
  }

  private launchctl(args: readonly string[]): Promise<ProcessResult> {
    return this.run("launchctl", args);
  }

  /** why: ADR 0134 §2: `-n`, so no step waits on a password; `authorize` asked, and `sudo` finds that approval only from the same terminal. */
  private sudo(args: readonly string[], input?: string): Promise<ProcessResult> {
    return this.run("sudo", ["-n", ...args], {
      keepsTerminal: true,
      ...(input === undefined ? {} : { input }),
    });
  }

  private async checkedSudo(args: readonly string[], input?: string): Promise<void> {
    const result = await this.sudo(args, input);
    if (result.code !== 0) failure("sudo", ["-n", ...args], result);
  }

  /** why: ADR 0134 §2: the one step that may ask for the password, on the terminal; it asks nothing while an earlier approval holds. */
  private async authorize(approval: SudoApproval | undefined): Promise<void> {
    if (approval === "held") {
      if (await this.hasApproval()) return;
      throw new ServiceFailedError(
        "This change needs sudo, which has no approval now and is not asked here. Run sudo -v first, in the same terminal, then run this again",
      );
    }
    // why: a caller that explains the password and lets go of its terminal does neither for a question that is not asked.
    if (approval !== undefined && (await this.hasApproval())) return;
    const ask = async (): Promise<void> => {
      const result = await this.run("sudo", ["-v"], {
        timeoutMs: SUDO_PROMPT_TIMEOUT_MS,
        keepsTerminal: true,
      });
      if (result.code !== 0) failure("sudo", ["-v"], result);
    };
    await (approval === undefined ? ask() : approval(ask));
    // why: a Mac whose sudo keeps no approval passes the prompt and then refuses every `-n` step, after the daemon stopped.
    if (!(await this.hasApproval())) {
      throw new ServiceFailedError(
        "sudo took the password but does not remember it on this Mac (its timestamp_timeout may be 0), and this change needs it for several steps",
      );
    }
  }

  private async hasApproval(): Promise<boolean> {
    return (await this.sudo([ROOT_PROGRAMS.true])).code === 0;
  }

  /** why: macOS lets the group `admin` use sudo. A user outside it may have a rule of their own, which only a sudo that needs no password can show without asking. */
  private async mayUseSudo(): Promise<boolean> {
    const groups = await this.run("id", ["-Gn"]);
    return groups.stdout.trim().split(/\s+/).includes("admin") || (await this.hasApproval());
  }

  async startChoices({ role }: ServiceDefinition): Promise<StartChoices> {
    const atLogin = (await this.loaded(this.domain()))
      ? {}
      : { refused: "needs you logged in at this Mac's screen" };
    if (role !== "worker") return { atLogin };
    const atBoot = (await this.mayUseSudo()) ? {} : { refused: "needs an administrator account" };
    return { atLogin, atBoot };
  }

  private atBoot(definition: ServiceDefinition): { readonly name: string; readonly path: string } {
    return atBootService(definition.name, this.options.uid);
  }

  isAtBoot(definition: ServiceDefinition): Promise<boolean> {
    return this.options.filesystem.exists(this.atBoot(definition).path);
  }

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    if (await this.isAtBoot(definition)) {
      const boot = this.atBoot(definition);
      const state = await this.stateOf(definition, boot, SYSTEM_DOMAIN);
      return { ...state, name: boot.name, atBoot: true };
    }
    if (!(await this.options.filesystem.exists(definition.path))) return { state: "not-installed" };
    return this.stateOf(definition, definition, this.domain());
  }

  private launcherOf(definition: ServiceDefinition): LauncherPaths {
    return launcherPaths(dirname(definition.logPath));
  }

  async saved(definition: ServiceDefinition): Promise<SavedDaemon | undefined> {
    const { filesystem } = this.options;
    const { path } = (await this.isAtBoot(definition)) ? this.atBoot(definition) : definition;
    if (!(await filesystem.exists(path))) return undefined;
    const converted = await this.run("plutil", ["-convert", "json", "-o", "-", path]);
    const plist = converted.code === 0 ? savedInPlist(converted.stdout) : undefined;
    const { program, serviceFile } = this.launcherOf(definition);
    if (plist?.command !== program) return plist;
    const file = await readServiceFile(filesystem, serviceFile);
    return file === undefined
      ? undefined
      : { command: file.node, args: [file.main, ...file.args], environment: file.environment };
  }

  /** why: ADR 0138 §2: a service on the launcher names its Node and `main.js` in `service.json`, one on the plist of ADR 0112 in the plist. */
  private async savedService(definition: ServiceDefinition, path: string): Promise<SavedService> {
    const convertArgs = ["-convert", "json", "-o", "-", path];
    const converted = await this.run("plutil", convertArgs);
    if (converted.code !== 0) failure("plutil", convertArgs, converted);
    const paths = savedPaths(converted.stdout);
    const { program, serviceFile } = this.launcherOf(definition);
    if (paths[0] !== program) return { node: paths[0], paths, missing: [] };
    const service = await readServiceFile(this.options.filesystem, serviceFile);
    return service === undefined
      ? { node: undefined, paths: [program], missing: [serviceFile] }
      : { node: service.node, paths: [program, service.node, service.main], missing: [] };
  }

  private async missingPaths(definition: ServiceDefinition, path: string): Promise<string[]> {
    const saved = await this.savedService(definition, path);
    const missing: string[] = [];
    for (const needed of saved.paths) {
      if (!(await this.options.filesystem.exists(needed))) missing.push(needed);
    }
    return [...missing, ...saved.missing];
  }

  private async loaded(domain: string, name?: string): Promise<boolean> {
    // why: printing a job of the system domain needs no root, so status asks for no password.
    const target = name === undefined ? domain : `${domain}/${name}`;
    return (await this.launchctl(["print", target])).code === 0;
  }

  private async stateOf(
    definition: ServiceDefinition,
    { name, path }: InstalledService,
    domain: string,
  ): Promise<Exclude<ServiceState, { readonly state: "not-installed" }>> {
    const missing = await this.missingPaths(definition, path);
    if (missing.length > 0) return { state: "broken", path, missing };
    return { state: (await this.loaded(domain, name)) ? "installed" : "not-loaded", path };
  }

  async nodeVersion(definition: ServiceDefinition): Promise<string | undefined> {
    try {
      const path = (await this.isAtBoot(definition))
        ? this.atBoot(definition).path
        : definition.path;
      if (!(await this.options.filesystem.exists(path))) return undefined;
      const { node } = await this.savedService(definition, path);
      if (node === undefined) return undefined;
      // why: with the caller's NODE_OPTIONS an older Node can refuse a flag it does not know, and
      // the service never runs with them.
      const answer = await this.options.runner.run(node, ["--version"], {
        env: {},
        timeoutMs: NODE_VERSION_TIMEOUT_MS,
      });
      return answer.code === 0 ? NODE_VERSION_PATTERN.exec(answer.stdout)?.[1] : undefined;
    } catch {
      return undefined;
    }
  }

  async prepare(
    definition: ServiceDefinition,
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ): Promise<void> {
    if (change === "install") {
      if (options?.atBoot !== undefined) {
        await this.prepareAtBoot(definition, options.atBoot, options.approval);
        return;
      }
      await this.requireLogin(definition);
    }
    if (await this.isAtBoot(definition)) await this.authorize(options?.approval);
  }

  private async prepareAtBoot(
    definition: ServiceDefinition,
    account: AtBootAccount,
    approval: SudoApproval | undefined,
  ): Promise<void> {
    if (await this.isInstalledAsIs(definition, account)) {
      // why: this service stays loaded, so a command that starts it as soon as its daemon has stopped must already find the new Node in `service.json`.
      await this.writeLauncher(definition);
      return;
    }
    await this.authorize(approval);
  }

  private async requireLogin(definition: ServiceDefinition): Promise<void> {
    if (!(await this.loaded(this.domain()))) {
      const other =
        definition.role === "worker"
          ? ", or install a service that starts at boot: simlock daemon install --at-boot"
          : "";
      throw new ServiceFailedError(
        `Nobody is logged in at the screen as this user, so the login service cannot start. Log in there${other}.`,
      );
    }
  }

  async install(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService> {
    return restoring(this, definition, options?.approval, () => this.replace(definition, options));
  }

  private async replace(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService> {
    if (options?.atBoot !== undefined) {
      await this.installAtBoot(definition, options.atBoot, options.approval);
      return this.atBoot(definition);
    }
    const { filesystem } = this.options;
    const program = await this.programFor(definition);
    // why: the files come first, because a full disk must leave the service that is there.
    await ensureLog(filesystem, definition.logPath);
    await this.writeLauncher(definition);
    // why: ADR 0134 §3: one service per role and home, so the LaunchDaemon goes before the agent comes.
    if (await this.isAtBoot(definition)) await this.removeAtBoot(definition, options?.approval);
    await this.unload(this.domain(), definition.name);
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, plistFor(definition, program));
    const bootstrapArgs = ["bootstrap", this.domain(), definition.path];
    let loaded: ProcessResult | undefined;
    try {
      loaded = await this.launchctl(bootstrapArgs);
    } finally {
      if (loaded?.code !== 0) await filesystem.rm(definition.path);
    }
    if (loaded.code !== 0) failure("launchctl", bootstrapArgs, loaded);
    // why: only now, because a load that failed brings back the service that may need it.
    if (!(await this.hasLauncher(definition))) await this.removeLauncher(definition);
    return { name: definition.name, path: definition.path };
  }

  private async hasLauncher(definition: ServiceDefinition): Promise<boolean> {
    return packageHasLauncher(this.options.filesystem, mainOf(definition));
  }

  private async programFor(definition: ServiceDefinition): Promise<PlistProgram> {
    return (await this.hasLauncher(definition))
      ? launcherProgram(this.launcherOf(definition))
      : envProgram(definition);
  }

  /** why: ADR 0138 §1 and §2: all of it belongs to the user and is written without root, for a LaunchDaemon too: launchd runs the copy as that user, so whoever can change it gains nothing. */
  private async writeLauncher(definition: ServiceDefinition): Promise<void> {
    if (!(await this.hasLauncher(definition))) return;
    const { filesystem } = this.options;
    const paths = this.launcherOf(definition);
    const [main = "", ...args] = definition.args;
    await copyApp(filesystem, main, paths);
    await this.register(["-f", paths.app]);
    await writeServiceFile(filesystem, paths, {
      node: definition.command,
      main,
      args,
      environment: definition.environment,
      stopLimitMs: STOP_LIMIT_SECONDS * 1000,
    });
  }

  /** why: Launch Services is what turns the bundle id in the plist into the name Simlock in Login Items. Only that name depends on it, so a failure stops nothing. */
  private async register(args: readonly string[]): Promise<void> {
    await this.run(LSREGISTER, args).catch(() => undefined);
  }

  /** why: launchd refuses to load a job whose last process still runs, and the launcher's folder may go only when no launcher runs, so this ends when launchd no longer knows the job. */
  private async unload(domain: string, name: string): Promise<void> {
    const args = ["bootout", `${domain}/${name}`];
    const system = domain === SYSTEM_DOMAIN;
    const asked = system
      ? await this.sudo([ROOT_PROGRAMS.launchctl, ...args])
      : await this.launchctl(args);
    const { clock } = this.options;
    const deadline = clock.now() + LAUNCHER_STOP_LIMIT_SECONDS * 1000;
    while (await this.loaded(domain, name)) {
      if (asked.code !== 0 && asked.code !== BOOTOUT_IN_PROGRESS) {
        failure(system ? "sudo -n launchctl" : "launchctl", args, asked);
      }
      if (clock.now() >= deadline) {
        throw new ServiceFailedError(
          `${name} did not stop within ${String(LAUNCHER_STOP_LIMIT_SECONDS)} s`,
        );
      }
      await this.pause();
    }
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => this.options.clock.setTimer(LAUNCHD_POLL_MS, resolve));
  }

  private async atBootPlist(
    definition: ServiceDefinition,
    account: AtBootAccount,
  ): Promise<string> {
    const groupArgs = ["-gn", account.user];
    const group = await this.run("id", groupArgs);
    if (group.code !== 0) failure("id", groupArgs, group);
    const { name } = this.atBoot(definition);
    return plistFor({ ...definition, name }, await this.programFor(definition), {
      ...account,
      group: group.stdout.trim(),
    });
  }

  /** why: ADR 0134 §3: an install that would write the plist that is there and loaded needs no root, so it asks for no password. With the launcher that is every install after the first, on whichever Node. */
  private async isInstalledAsIs(
    definition: ServiceDefinition,
    account: AtBootAccount,
  ): Promise<boolean> {
    if (!(await this.isAtBoot(definition))) return false;
    const { name, path } = this.atBoot(definition);
    const plist = await this.atBootPlist(definition, account);
    if ((await this.options.filesystem.readFile(path)) !== plist) return false;
    return this.loaded(SYSTEM_DOMAIN, name);
  }

  private async installAtBoot(
    definition: ServiceDefinition,
    account: AtBootAccount,
    approval: SudoApproval | undefined,
  ): Promise<void> {
    const { filesystem } = this.options;
    if (await this.isInstalledAsIs(definition, account)) {
      await this.removeAgent(definition);
      return;
    }
    const boot = this.atBoot(definition);
    const plist = await this.atBootPlist(definition, account);
    await this.authorize(approval);
    await ensureLog(filesystem, definition.logPath);
    await this.writeLauncher(definition);
    // why: ADR 0134 §3: the agent would start a second daemon at the next login.
    await this.removeAgent(definition);
    await this.unload(SYSTEM_DOMAIN, boot.name);
    const { launchctl, rm } = ROOT_PROGRAMS;
    const bootstrapArgs = [launchctl, "bootstrap", SYSTEM_DOMAIN, boot.path];
    let loaded: ProcessResult | undefined;
    try {
      await this.writeAsRoot(boot.path, plist);
      loaded = await this.sudo(bootstrapArgs);
    } finally {
      // why: a load that failed or hung leaves no file behind, which would start a worker at the next boot.
      if (loaded?.code !== 0) await this.sudo([rm, "-f", boot.path]);
    }
    if (loaded.code !== 0) failure("sudo", ["-n", ...bootstrapArgs], loaded);
    if (!(await this.hasLauncher(definition))) await this.removeLauncher(definition);
  }

  /** why: the text goes to root through a pipe. A file staged where the user can write could be changed before root copies it, and a plist without `UserName` runs as root. */
  private async writeAsRoot(path: string, plist: string): Promise<void> {
    const owner = ["-o", "root", "-g", "wheel", "-m", "644"];
    await this.checkedSudo([ROOT_PROGRAMS.install, ...owner, "/dev/null", path]);
    await this.checkedSudo([ROOT_PROGRAMS.tee, path], plist);
  }

  private async removeAgent(definition: ServiceDefinition): Promise<void> {
    await this.unload(this.domain(), definition.name);
    const { filesystem } = this.options;
    if (await filesystem.exists(definition.path)) await filesystem.rm(definition.path);
  }

  private async removeAtBoot(
    definition: ServiceDefinition,
    approval: SudoApproval | undefined,
  ): Promise<void> {
    const { name, path } = this.atBoot(definition);
    await this.authorize(approval);
    await this.unload(SYSTEM_DOMAIN, name);
    await this.checkedSudo([ROOT_PROGRAMS.rm, "-f", path]);
  }

  async uninstall(definition: ServiceDefinition, options?: SudoOptions): Promise<void> {
    await restoring(this, definition, options?.approval, async () => {
      if (await this.isAtBoot(definition)) await this.removeAtBoot(definition, options?.approval);
      await this.removeAgent(definition);
      await this.removeLauncher(definition);
    });
  }

  private async read(path: string): Promise<string | undefined> {
    const { filesystem } = this.options;
    return (await filesystem.exists(path)) ? filesystem.readFile(path) : undefined;
  }

  /** why: the job of one domain: its plist, and whether launchd has it, which a file alone does not say. */
  private async jobIn(domain: string, name: string, path: string): Promise<ServiceJob> {
    const plist = await this.read(path);
    return {
      domain,
      name,
      path,
      plist,
      loaded: plist !== undefined && (await this.loaded(domain, name)),
    };
  }

  private async jobs(definition: ServiceDefinition): Promise<readonly ServiceJob[]> {
    const { name, path } = this.atBoot(definition);
    const agent = await this.jobIn(this.domain(), definition.name, definition.path);
    // why: a gateway has no service that starts at boot (ADR 0134 §1).
    return definition.role === "worker"
      ? [await this.jobIn(SYSTEM_DOMAIN, name, path), agent]
      : [agent];
  }

  async backup(definition: ServiceDefinition): Promise<ServiceBackup> {
    const jobs = await this.jobs(definition);
    const file = await this.read(this.launcherOf(definition).serviceFile);
    const kindOf = ({ domain }: ServiceJob) => (domain === SYSTEM_DOMAIN ? "boot" : "login");
    const [installed] = jobs.filter(({ plist }) => plist !== undefined);
    return {
      kind: installed === undefined ? "none" : kindOf(installed),
      restore: async (approval) => {
        const now = await this.jobs(definition);
        const rewritten = (await this.read(this.launcherOf(definition).serviceFile)) !== file;
        const held = await this.hasApprovalFor(jobs);
        const changed = jobs.filter(({ domain, loaded, plist }, index) => {
          if (now[index]?.plist !== plist) return true;
          if (!loaded) return false;
          // why: under the launcher the plist never changes, and a worker that hangs with the new values would go on. launchd starts one that ended again by itself, so that alone is worth no password.
          return now[index]?.loaded !== true || (rewritten && (held || domain !== SYSTEM_DOMAIN));
        });
        const asRoot = changed.some(({ domain }) => domain === SYSTEM_DOMAIN);
        if (asRoot && !held) await this.authorize(approval);
        for (const { domain, name } of changed) await this.unload(domain, name);
        await this.restoreLauncher(definition, file, installed);
        for (const job of changed) await this.restoreJob(job);
      },
    };
  }

  private async hasApprovalFor(jobs: readonly ServiceJob[]): Promise<boolean> {
    const now = await Promise.all(jobs.map(({ path }) => this.read(path)));
    const system = jobs.some(
      ({ domain, plist }, index) =>
        domain === SYSTEM_DOMAIN && (plist !== undefined || now[index] !== undefined),
    );
    return system && (await this.hasApproval());
  }

  private async restoreJob({ domain, loaded, path, plist }: ServiceJob): Promise<void> {
    const { filesystem } = this.options;
    const system = domain === SYSTEM_DOMAIN;
    if (plist === undefined) {
      if (system) await this.checkedSudo([ROOT_PROGRAMS.rm, "-f", path]);
      else await filesystem.rm(path);
      return;
    }
    if (system) await this.writeAsRoot(path, plist);
    else {
      await filesystem.mkdirp(dirname(path));
      await filesystem.writeFileAtomic(path, plist);
    }
    if (!loaded) return;
    const args = ["bootstrap", domain, path];
    if (system) await this.checkedSudo([ROOT_PROGRAMS.launchctl, ...args]);
    else {
      const result = await this.launchctl(args);
      if (result.code !== 0) failure("launchctl", args, result);
    }
  }

  /** why: `text` is what `service.json` held; `undefined` when the service had no launcher, or there was none. */
  private async restoreLauncher(
    definition: ServiceDefinition,
    text: string | undefined,
    installed: ServiceJob | undefined,
  ): Promise<void> {
    const { filesystem } = this.options;
    const paths = this.launcherOf(definition);
    if (text === undefined || installed === undefined) {
      await this.removeUnusedLauncher(definition);
      return;
    }
    await filesystem.mkdirp(paths.folder, { mode: DATA_DIRECTORY_MODE });
    if ((await this.read(paths.serviceFile)) !== text) {
      await filesystem.writeFileAtomic(paths.serviceFile, text, { mode: 0o600 });
    }
    // why: the change may have brought the app of another copy of Simlock.
    await this.refreshLauncher(definition);
    if (installed.plist?.includes(paths.program) && !(await filesystem.exists(paths.program))) {
      throw new ServiceFailedError(`${paths.program} is gone`);
    }
  }

  /** why: only after `unload`: the folder holds the record a launcher that runs has locked, which is what keeps a second one from starting beside it. */
  private async removeLauncher(definition: ServiceDefinition): Promise<void> {
    const { app, folder } = this.launcherOf(definition);
    if (!(await this.options.filesystem.exists(folder))) return;
    await this.register(["-u", app]);
    await this.options.filesystem.rm(folder);
  }

  /** why: a load that failed leaves no service, and `daemon uninstall` then has nothing to remove. A load that hung may still have loaded the job, whose launcher needs the folder. The load's own error is the one to report. */
  private async removeUnusedLauncher(definition: ServiceDefinition): Promise<void> {
    if (!(await this.options.filesystem.exists(this.launcherOf(definition).folder))) return;
    try {
      if (await this.loaded(this.domain(), definition.name)) return;
      if (await this.loaded(SYSTEM_DOMAIN, this.atBoot(definition).name)) return;
      await this.removeLauncher(definition);
    } catch {
      return;
    }
  }

  /** why: ADR 0138 §8: an update brings its own launcher, compared with the package of the `main.js` the service runs, so a command of another checkout replaces nothing. The copy that is there still starts that daemon, so a failure waits for the next start. */
  private async refreshLauncher(definition: ServiceDefinition): Promise<void> {
    const { filesystem } = this.options;
    const paths = this.launcherOf(definition);
    try {
      const service = await readServiceFile(filesystem, paths.serviceFile);
      if (service === undefined || !(await packageHasLauncher(filesystem, service.main))) return;
      const there = await filesystem.exists(paths.program);
      if (there && (await isPackagedApp(filesystem, service.main, paths))) return;
      await copyApp(filesystem, service.main, paths);
      await this.register(["-f", paths.app]);
    } catch {
      return;
    }
  }

  private async runningPid(target: string): Promise<string | undefined> {
    const printed = await this.launchctl(["print", target]);
    return printed.code === 0 ? JOB_PID_PATTERN.exec(printed.stdout)?.[1] : undefined;
  }

  /**
   * why: ADR 0138 §5: a kickstart of a running job does nothing, so one asked for while the last
   * daemon ends would start no other. A daemon gives its socket up last, so a job that runs with no
   * socket is ending or has only just started, and the wait ends with the process or with the
   * socket, whichever comes first. It is bounded like a start.
   */
  private async waitForEndingJob(definition: ServiceDefinition, target: string): Promise<void> {
    const { clock, filesystem } = this.options;
    const socket = resolveDaemonSocketPath(dirname(definition.logPath), "darwin");
    const deadline = clock.now() + DAEMON_STARTUP_TIMEOUT_MS;
    const pid = await this.runningPid(target);
    let running = pid;
    while (running !== undefined && running === pid && !(await filesystem.exists(socket))) {
      if (clock.now() >= deadline) {
        throw new ServiceFailedError(
          `${target} still runs (pid ${running}) and answered nothing for ${String(DAEMON_STARTUP_TIMEOUT_MS / 1000)} s, so launchd starts no other`,
        );
      }
      await this.pause();
      running = await this.runningPid(target);
    }
  }

  async start(definition: ServiceDefinition): Promise<void> {
    // why: ADR 0134 §4: launchd lets the user a LaunchDaemon runs as start it, so no start asks for root.
    const target = (await this.isAtBoot(definition))
      ? `${SYSTEM_DOMAIN}/${this.atBoot(definition).name}`
      : `${this.domain()}/${definition.name}`;
    await this.refreshLauncher(definition);
    await this.waitForEndingJob(definition, target);
    const args = ["kickstart", target];
    const started = await this.launchctl(args);
    if (started.code !== 0) failure("launchctl", args, started);
  }
}

export interface SystemdServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
}

function unitFor(definition: ServiceDefinition): string {
  const variables = Object.entries(definition.environment)
    .map(([key, value]) => `Environment="${key}=${value}"`)
    .join("\n");
  return `[Unit]
Description=simlock ${definition.role} daemon
StartLimitIntervalSec=0

[Service]
ExecStart=${[definition.command, ...definition.args].join(" ")}
${variables}
Restart=on-failure
RestartSec=10
KillMode=process
TimeoutStopSec=${String(STOP_LIMIT_SECONDS)}
StandardOutput=append:${definition.logPath}
StandardError=append:${definition.logPath}

[Install]
WantedBy=default.target
`;
}

function savedUnitPaths(unit: string): readonly string[] {
  const line = unit.split("\n").find((candidate) => candidate.startsWith("ExecStart="));
  return (line?.slice("ExecStart=".length).trim().split(/\s+/) ?? [])
    .slice(0, 2)
    .filter((path) => path !== "");
}

export class SystemdServiceManager implements ServiceManager {
  readonly manager = "systemd";

  constructor(private readonly options: SystemdServiceManagerOptions) {}

  private async systemctl(args: readonly string[]): Promise<ProcessResult> {
    const userArgs = ["--user", ...args];
    let result: ProcessResult;
    try {
      result = await this.options.runner.run("systemctl", userArgs, {
        timeoutMs: LAUNCHCTL_TIMEOUT_MS,
      });
    } catch (error: unknown) {
      const reason = errorMessage(error);
      throw new ServiceFailedError(`systemctl ${userArgs.join(" ")} failed: ${reason}`);
    }
    if (result.code === null) {
      throw new ServiceFailedError(`systemctl ${userArgs.join(" ")} did not finish within 10 s`);
    }
    return result;
  }

  private async checked(args: readonly string[]): Promise<void> {
    const result = await this.systemctl(args);
    if (result.code !== 0) failure("systemctl", ["--user", ...args], result);
  }

  /** why: #2788 covers the macOS service only; the other managers name no Node warning. */
  async nodeVersion(): Promise<string | undefined> {
    return undefined;
  }

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    const { filesystem } = this.options;
    if (!(await filesystem.exists(definition.path))) return { state: "not-installed" };
    const saved = savedUnitPaths(await filesystem.readFile(definition.path));
    if (saved.length === 0) {
      return { state: "broken", path: definition.path, missing: [definition.path] };
    }
    const missing: string[] = [];
    for (const path of saved) if (!(await filesystem.exists(path))) missing.push(path);
    if (missing.length > 0) return { state: "broken", path: definition.path, missing };
    const loaded = await this.enabled(definition);
    return { state: loaded ? "installed" : "not-loaded", path: definition.path };
  }

  async isAtBoot(): Promise<boolean> {
    return false;
  }

  async saved({ path }: ServiceDefinition): Promise<SavedDaemon | undefined> {
    const { filesystem } = this.options;
    return (await filesystem.exists(path))
      ? savedInUnit(await filesystem.readFile(path))
      : undefined;
  }

  async startChoices(): Promise<StartChoices> {
    // why: it answers from the user's own manager and changes nothing; with no session and no linger there is none to ask.
    const asked = await this.systemctl(["show-environment"]).catch(() => undefined);
    return {
      atLogin: asked?.code === 0 ? {} : { refused: "needs a login session of yours, or linger" },
    };
  }

  async prepare(): Promise<void> {
    // why: nothing here can refuse before the change itself.
  }

  private async enabled({ name }: ServiceDefinition): Promise<boolean> {
    const asked = await this.systemctl(["is-enabled", `${name}.service`]).catch(() => undefined);
    return asked?.code === 0 && asked.stdout.trim() === "enabled";
  }

  private async unit({ path }: ServiceDefinition): Promise<string | undefined> {
    const { filesystem } = this.options;
    return (await filesystem.exists(path)) ? filesystem.readFile(path) : undefined;
  }

  async backup(definition: ServiceDefinition): Promise<ServiceBackup> {
    const { filesystem } = this.options;
    const { name, path } = definition;
    const text = await this.unit(definition);
    if (text === undefined) {
      return {
        kind: "none",
        restore: async () => {
          if ((await this.unit(definition)) === undefined) return;
          // why: the start that failed may have left the unit enabled or not, and only its file must go.
          await this.systemctl(["disable", "--now", `${name}.service`]).catch(() => undefined);
          await filesystem.rm(path);
          await this.systemctl(["daemon-reload"]).catch(() => undefined);
        },
      };
    }
    const enabled = await this.enabled(definition);
    return {
      kind: "login",
      restore: async () => {
        const same = (await this.unit(definition)) === text;
        if (same && (!enabled || (await this.enabled(definition)))) return;
        await filesystem.writeFileAtomic(path, text);
        await this.checked(["daemon-reload"]);
        if (enabled) await this.checked(["enable", "--now", `${name}.service`]);
      },
    };
  }

  async install(definition: ServiceDefinition): Promise<InstalledService> {
    const { filesystem } = this.options;
    return restoring(this, definition, undefined, async () => {
      await ensureLog(filesystem, definition.logPath);
      await filesystem.mkdirp(dirname(definition.path));
      await filesystem.writeFileAtomic(definition.path, unitFor(definition));
      await this.checked(["daemon-reload"]);
      await this.checked(["enable", "--now", `${definition.name}.service`]);
      return { name: definition.name, path: definition.path };
    });
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    await restoring(this, definition, undefined, async () => {
      await this.checked(["disable", "--now", `${definition.name}.service`]);
      await this.options.filesystem.rm(definition.path);
      await this.checked(["daemon-reload"]);
    });
  }

  async start(definition: ServiceDefinition): Promise<void> {
    await this.checked(["start", `${definition.name}.service`]);
  }
}

export interface TaskSchedulerServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly systemRoot?: string;
}

const WHOAMI_ARGS = ["/user", "/fo", "csv", "/nh"];

function xmlUnescape(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function taskArguments(xml: string): string {
  return xmlUnescape(/<Arguments>([\s\S]*?)<\/Arguments>/.exec(xml)?.[1] ?? "");
}

const TASK_NAMESPACE = "http://schemas.microsoft.com/windows/2004/02/mit/task";

function quoted(value: string): string {
  return `"${value}"`;
}

function taskXml(input: {
  readonly definition: ServiceDefinition;
  readonly sid: string;
  readonly installId: string;
  readonly systemRoot: string;
}): string {
  const { definition, sid, installId, systemRoot } = input;
  const [supervisor = "", ...flags] = definition.args;
  const environment = Buffer.from(JSON.stringify(definition.environment)).toString("base64url");
  const args = [
    "--headless",
    quoted(definition.command),
    quoted(supervisor),
    ...flags,
    "--task",
    definition.name,
    "--install-id",
    installId,
    "--environment",
    environment,
  ].join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="${TASK_NAMESPACE}">
  <RegistrationInfo><Description>simlock ${definition.role} daemon</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlText(sid)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xmlText(sid)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlText(`${systemRoot}\\System32\\conhost.exe`)}</Command><Arguments>${xmlText(args)}</Arguments></Exec></Actions>
</Task>
`;
}

export class TaskSchedulerServiceManager implements ServiceManager {
  readonly manager = "task-scheduler";

  constructor(private readonly options: TaskSchedulerServiceManagerOptions) {}

  private async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    const result = await this.options.runner.run(command, args, {
      timeoutMs: LAUNCHCTL_TIMEOUT_MS,
    });
    if (result.code === null) {
      throw new ServiceFailedError(`${[command, ...args].join(" ")} did not finish within 10 s`);
    }
    return result;
  }

  private async checked(command: string, args: readonly string[]): Promise<ProcessResult> {
    const result = await this.run(command, args);
    if (result.code !== 0) failure(command, args, result);
    return result;
  }

  private async hasDesktopSession(): Promise<boolean> {
    try {
      // why: plain whoami writes the OEM code page, which garbles a non-ASCII account name and makes the tasklist filter match nothing.
      const user = await this.checked("cmd.exe", [
        "/d",
        "/c",
        `chcp 65001 >nul && whoami ${WHOAMI_ARGS.join(" ")}`,
      ]);
      const account = /^"([^"]*)"/.exec(user.stdout.trim())?.[1];
      if (account === undefined) return false;
      const listed = await this.checked("tasklist", [
        "/fi",
        `USERNAME eq ${account}`,
        "/fi",
        "SESSION ne 0",
        "/fo",
        "csv",
        "/nh",
      ]);
      return listed.stdout.split(/\r?\n/).some((line) => line.startsWith('"'));
    } catch (error: unknown) {
      if (error instanceof ServiceFailedError) return false;
      throw error;
    }
  }

  /** why: a task whose arguments do not hold the two paths is as broken as one whose paths are gone; its own path stands for them, as systemd's unit path does. */
  private async missingPaths(xml: string, definition: ServiceDefinition): Promise<string[]> {
    const saved = /--headless\s+"([^"]*)"\s+"([^"]*)"/.exec(taskArguments(xml));
    if (saved === null) return [definition.path];
    const missing: string[] = [];
    for (const path of saved.slice(1, 3)) {
      if (!(await this.options.filesystem.exists(path))) missing.push(path);
    }
    return missing;
  }

  /** why: #2788 covers the macOS service only; the other managers name no Node warning. */
  async nodeVersion(): Promise<string | undefined> {
    return undefined;
  }

  private query({ name }: ServiceDefinition): Promise<ProcessResult> {
    // why: plain schtasks writes the OEM code page, which garbles a non-ASCII path.
    const command = `chcp 65001 >nul && schtasks /query /tn ${name} /xml`;
    return this.run("cmd.exe", ["/d", "/c", command]);
  }

  async saved(definition: ServiceDefinition): Promise<SavedDaemon | undefined> {
    const queried = await this.query(definition);
    return queried.code === 0 ? savedInTask(taskArguments(queried.stdout)) : undefined;
  }

  async startChoices(): Promise<StartChoices> {
    const refused = "needs you logged in at this machine's screen";
    return { atLogin: (await this.hasDesktopSession()) ? {} : { refused } };
  }

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    const queried = await this.query(definition);
    if (queried.code !== 0) return { state: "not-installed" };
    const missing = await this.missingPaths(queried.stdout, definition);
    if (missing.length > 0) return { state: "broken", path: definition.path, missing };
    const disabled = /<Settings>[\s\S]*?<Enabled>\s*false\s*<\/Enabled>/i.test(queried.stdout);
    const loaded = !disabled && (await this.hasDesktopSession());
    return { state: loaded ? "installed" : "not-loaded", path: definition.path };
  }

  async isAtBoot(): Promise<boolean> {
    return false;
  }

  async prepare(): Promise<void> {
    // why: nothing here can refuse before the change itself.
  }

  async install(definition: ServiceDefinition): Promise<InstalledService> {
    const { filesystem } = this.options;
    await ensureLog(filesystem, definition.logPath);
    const user = await this.checked("whoami", WHOAMI_ARGS);
    const sid = /^"[^"]*","([^"]*)"/.exec(user.stdout.trim())?.[1];
    if (sid === undefined) throw new ServiceFailedError("whoami /user printed no SID");
    const xml = taskXml({
      definition,
      sid,
      installId: randomUUID(),
      systemRoot: this.options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows",
    });
    await this.register(definition, xml);
    return { name: definition.name, path: definition.path };
  }

  /** why: `/create /f` replaces the task or leaves the old one, so a registration that fails loses nothing. */
  private async register({ logPath, name }: ServiceDefinition, xml: string): Promise<void> {
    const { filesystem } = this.options;
    const xmlPath = join(dirname(logPath), "service-task.xml");
    await filesystem.writeFileAtomic(xmlPath, `\uFEFF${xml}`, { encoding: "utf16le" });
    try {
      await this.run("schtasks", ["/end", "/tn", name]);
      await this.checked("schtasks", ["/create", "/tn", name, "/xml", xmlPath, "/f"]);
    } finally {
      await filesystem.rm(xmlPath);
    }
  }

  async backup(definition: ServiceDefinition): Promise<ServiceBackup> {
    const before = await this.query(definition);
    return {
      kind: before.code === 0 ? "login" : "none",
      restore: async () => {
        const now = await this.query(definition);
        if (before.code !== 0) {
          if (now.code === 0) await this.uninstall(definition);
        } else if (now.code !== 0 || now.stdout !== before.stdout) {
          await this.register(definition, before.stdout.replace(/^\uFEFF/, "").trimStart());
        }
      },
    };
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    await this.checked("schtasks", ["/delete", "/tn", definition.name, "/f"]);
  }

  async start(definition: ServiceDefinition): Promise<void> {
    await this.checked("schtasks", ["/run", "/tn", definition.name]);
  }
}

export function productionServiceManager(
  platform: NodeJS.Platform,
  dependencies: {
    readonly runner: ProcessRunner;
    readonly filesystem: Filesystem;
    readonly uid: number;
    readonly clock: Clock;
  },
): ServiceManager | undefined {
  if (platform === "linux") return new SystemdServiceManager(dependencies);
  if (platform === "win32") return new TaskSchedulerServiceManager(dependencies);
  return platform === "darwin" ? new LaunchdServiceManager(dependencies) : undefined;
}
