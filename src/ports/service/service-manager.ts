import { createHash } from "node:crypto";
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
import {
  ensureLog,
  failure,
  SERVICE_CALL_TIMEOUT_MS,
  waitForStop,
  wasInterrupted,
  xmlText,
} from "./service-calls.js";
import { type Remains, type ServiceBackup, ServiceFailedError } from "./service-restore.js";
import { savedInPlist, type SavedDaemon } from "./saved-daemon.js";
import { SystemdServiceManager } from "./systemd-service.js";
import { TaskSchedulerServiceManager } from "./task-scheduler-service.js";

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

export interface ChangeOptions {
  readonly approval?: SudoApproval | undefined;
  /** why: gets one line for a worker whose stop takes longer than a moment, because it may take minutes. */
  readonly onWait?: ((line: string) => void) | undefined;
}

export interface ServiceInstallOptions extends ChangeOptions {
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
  /** why: read before a change, so `restoring` can undo one that failed; it asks for no password and writes nothing. */
  backup(definition: ServiceDefinition): Promise<ServiceBackup>;
  /** why: asked before a person chooses, so it asks for no password and changes nothing. */
  startChoices(definition: ServiceDefinition): Promise<StartChoices>;
  /** why: ADR 0134 §2 and §7: on macOS a declined `sudo` and a missing login session refuse here, before the caller stops the daemon. It writes nothing. What a load itself refuses shows only later. */
  prepare(
    definition: ServiceDefinition,
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ): Promise<void>;
  /** why: a boot service on the launcher stays loaded through an install, so a command that starts it as soon as its daemon has stopped must already find the new Node in `service.json`. It runs right before the stop. */
  stage(definition: ServiceDefinition, options?: ServiceInstallOptions): Promise<void>;
  /** why: a failure of this one or of `uninstall` leaves the change half done; `restoring` around the whole change is what undoes it. */
  install(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService>;
  uninstall(definition: ServiceDefinition, options?: ChangeOptions): Promise<void>;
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
      remains: async () => ({ remains: "not-loaded" }),
    };
  }

  async stage(): Promise<void> {}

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

interface ServiceTarget extends InstalledService {
  readonly domain: string;
}

interface ServiceJob extends ServiceTarget {
  readonly plist: string | undefined;
  readonly loaded: boolean;
  readonly pid: string | undefined;
}

/** why: everything a change can touch: both jobs, the one of the system domain first, and what `service.json` holds. */
interface ServiceSnapshot {
  readonly jobs: readonly ServiceJob[];
  readonly serviceFile: string | undefined;
}

/** why: `replace` puts the plist and the load back, which for the system domain needs root. `restart` ends a process that has the new values, which launchd lets the user do in both domains (ADR 0134). */
type Undo = "nothing" | "restart" | "replace";

function undoOf(was: ServiceJob, is: ServiceJob, rewritten: boolean): Undo {
  if (was.plist !== is.plist || was.loaded !== is.loaded) return "replace";
  if (!was.loaded || was.pid === is.pid) return "nothing";
  return rewritten || is.pid === undefined ? "restart" : "nothing";
}

interface JobUndo {
  readonly was: ServiceJob;
  readonly is: ServiceJob;
  readonly undo: Undo;
}

function undosOf(before: ServiceSnapshot, now: ServiceSnapshot): readonly JobUndo[] {
  const rewritten = now.serviceFile !== before.serviceFile;
  const inUse = jobInUse(before.jobs);
  // why: a second service that an earlier change left would start a second worker, so one that is gone now stays away.
  const staysAway = (was: ServiceJob, is: ServiceJob): boolean =>
    was.plist !== undefined && was !== inUse && is.plist === undefined && !is.loaded;
  return before.jobs
    .map((was, index) => ({ was, is: now.jobs[index] ?? was }))
    .filter(({ is, was }) => !staysAway(was, is))
    .map(({ is, was }) => ({ is, undo: undoOf(was, is, rewritten), was }))
    .filter(({ undo }) => undo !== "nothing");
}

export interface LaunchdServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly uid: number;
  readonly clock: Clock;
}

const STOP_LIMIT_SECONDS = 300;
// why: longer than the launcher's own limit and the 10 s it gives a Node it killed; launchd would otherwise kill the launcher first and leave a hung Node.
const LAUNCHER_STOP_LIMIT_SECONDS = STOP_LIMIT_SECONDS + 30;
const LAUNCHD_POLL_MS = 100;
// why: launchd leaves 10 s between two starts of a job.
const LAUNCHD_RESTART_LIMIT_MS = 11_000;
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

/** why: a step that something ended did not fail, and each one may run twice. */
const INTERRUPTED_TRIES = 3;
const SUDO_PROMPT_TIMEOUT_MS = 120_000;
const SYSTEM_DOMAIN = "system";

/** why: the exact commands, because `daemon uninstall` would take the service that came back away too. */
function leftoverOf({ domain, loaded, name, path, pid }: ServiceJob): string {
  const root = domain === SYSTEM_DOMAIN ? "sudo " : "";
  const unload = loaded ? `${root}launchctl bootout ${domain}/${name}; ` : "";
  const runs = pid === undefined ? "" : ", and its worker still runs";
  return `The new service is still there too, in ${path}${runs}. It would start a second worker after the next restart. To take it away: ${unload}${root}rm ${path}`;
}

/** why: a service with no launcher had none in `service.json`, and one that is left there belongs to the other service. */
function lostValues(before: ServiceSnapshot, now: ServiceSnapshot): boolean {
  return before.serviceFile !== undefined && now.serviceFile !== before.serviceFile;
}

/** why: ADR 0134 §3: one service, but a change that could not be undone may leave both. A worker that runs from the agent then counts, because a start of the other job would put a second one beside it. */
function jobInUse(jobs: readonly ServiceJob[]): ServiceJob | undefined {
  const there = jobs.filter(({ plist }) => plist !== undefined);
  const agent = there.find(({ domain }) => domain !== SYSTEM_DOMAIN);
  if (agent?.pid !== undefined) return agent;
  return there.find(({ loaded }) => loaded) ?? there[0];
}

function remainsOf(before: ServiceSnapshot, now: ServiceSnapshot): Remains {
  const was = jobInUse(before.jobs);
  const is = now.jobs.find(({ domain }) => domain === was?.domain);
  if (was === undefined || is === undefined) return { remains: "new" };
  // why: a second service that was here before the change is not what the change left.
  const other = now.jobs.find(
    (job, index) =>
      job !== is &&
      job.plist !== undefined &&
      (job.plist !== before.jobs[index]?.plist || job.loaded !== before.jobs[index]?.loaded),
  );
  const leftover = other === undefined ? undefined : leftoverOf(other);
  if (is.plist === undefined) return { remains: "gone", leftover };
  if (is.plist !== was.plist || lostValues(before, now)) return { remains: "new", leftover };
  const both = other !== undefined && is.loaded === was.loaded;
  return { remains: both ? "both" : "not-loaded", leftover };
}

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
      readonly ignoresTerminalSignals?: true;
      readonly input?: string;
    } = {},
    tries = INTERRUPTED_TRIES,
  ): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs ?? SERVICE_CALL_TIMEOUT_MS;
    const result = await this.options.runner.run(command, args, { ...options, timeoutMs });
    if (result.code === null) {
      const interrupted = wasInterrupted(result);
      if (interrupted && tries > 1) return this.run(command, args, options, tries - 1);
      const why = interrupted
        ? "was interrupted"
        : `did not finish within ${String(timeoutMs / 1000)} s`;
      throw new ServiceFailedError(`${[command, ...args].join(" ")} ${why}`);
    }
    return result;
  }

  private launchctl(args: readonly string[]): Promise<ProcessResult> {
    return this.run("launchctl", args);
  }

  /** why: ADR 0134 §2: `-n`, so no step waits on a password; `authorize` asked, and `sudo` finds that approval only from the same terminal. Ctrl-C there ends no step, because the change or its undoing goes on. */
  private sudo(args: readonly string[], input?: string): Promise<ProcessResult> {
    return this.run("sudo", ["-n", ...args], {
      keepsTerminal: true,
      ignoresTerminalSignals: true,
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
    // why: a caller that explains the password and lets go of its terminal does neither for a question that is not asked, and `sudo -v` is the one step Ctrl-C ends.
    if (await this.hasApproval()) return;
    const ask = async (): Promise<void> => {
      const prompt = { timeoutMs: SUDO_PROMPT_TIMEOUT_MS, keepsTerminal: true } as const;
      // why: Ctrl-C at the password is an answer, so it is not asked again.
      const result = await this.run("sudo", ["-v"], prompt, 1);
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

  private async inUse(definition: ServiceDefinition): Promise<ServiceTarget> {
    const agent = { domain: this.domain(), name: definition.name, path: definition.path };
    if (!(await this.isAtBoot(definition))) return agent;
    const boot = { domain: SYSTEM_DOMAIN, ...this.atBoot(definition) };
    if (!(await this.options.filesystem.exists(agent.path))) return boot;
    const jobs = [await this.jobIn(boot), await this.jobIn(agent)];
    return jobInUse(jobs) ?? boot;
  }

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    const service = await this.inUse(definition);
    if (!(await this.options.filesystem.exists(service.path))) return { state: "not-installed" };
    const state = await this.stateOf(definition, service, service.domain);
    return service.domain === SYSTEM_DOMAIN
      ? { ...state, name: service.name, atBoot: true }
      : state;
  }

  private launcherOf(definition: ServiceDefinition): LauncherPaths {
    return launcherPaths(dirname(definition.logPath));
  }

  async saved(definition: ServiceDefinition): Promise<SavedDaemon | undefined> {
    const { filesystem } = this.options;
    const { path } = await this.inUse(definition);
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
        if (await this.isInstalledAsIs(definition, options.atBoot)) return;
        await this.authorize(options.approval);
        return;
      }
      await this.requireLogin(definition);
    }
    if (await this.isAtBoot(definition)) await this.authorize(options?.approval);
  }

  async stage(definition: ServiceDefinition, options?: ServiceInstallOptions): Promise<void> {
    const account = options?.atBoot;
    if (account === undefined || !(await this.isInstalledAsIs(definition, account))) return;
    await this.writeLauncher(definition);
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
    if (options?.atBoot !== undefined) {
      await this.installAtBoot(definition, options.atBoot, options);
      return this.atBoot(definition);
    }
    const { filesystem } = this.options;
    const program = await this.programFor(definition);
    // why: the files come first, because a full disk must leave the service that is there.
    await ensureLog(filesystem, definition.logPath);
    await this.writeLauncher(definition);
    // why: ADR 0134 §3: one service per role and home, so the LaunchDaemon goes before the agent comes.
    if (await this.isAtBoot(definition)) await this.removeAtBoot(definition, options);
    await this.unload(this.domain(), definition.name, options);
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, plistFor(definition, program));
    const bootstrapArgs = ["bootstrap", this.domain(), definition.path];
    const loaded = await this.launchctl(bootstrapArgs);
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
  private async unload(
    domain: string,
    name: string,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    const args = ["bootout", `${domain}/${name}`];
    const system = domain === SYSTEM_DOMAIN;
    const asked = system
      ? await this.sudo([ROOT_PROGRAMS.launchctl, ...args])
      : await this.launchctl(args);
    await this.stopped(name, options, async () => {
      const loaded = await this.loaded(domain, name);
      if (loaded && asked.code !== 0 && asked.code !== BOOTOUT_IN_PROGRESS) {
        failure(system ? "sudo -n launchctl" : "launchctl", args, asked);
      }
      return loaded;
    });
  }

  private stopped(
    name: string,
    options: ChangeOptions | undefined,
    runs: () => Promise<boolean>,
  ): Promise<void> {
    const wait = { clock: this.options.clock, limitSeconds: LAUNCHER_STOP_LIMIT_SECONDS, name };
    return waitForStop({ ...wait, onWait: options?.onWait }, runs);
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
    options: ChangeOptions,
  ): Promise<void> {
    const { filesystem } = this.options;
    if (await this.isInstalledAsIs(definition, account)) {
      await this.removeAgent(definition, options);
      return;
    }
    const boot = this.atBoot(definition);
    const plist = await this.atBootPlist(definition, account);
    await this.authorize(options.approval);
    await ensureLog(filesystem, definition.logPath);
    await this.writeLauncher(definition);
    // why: ADR 0134 §3: the agent would start a second daemon at the next login.
    await this.removeAgent(definition, options);
    await this.unload(SYSTEM_DOMAIN, boot.name, options);
    await this.writeAsRoot(boot.path, plist);
    await this.checkedSudo([ROOT_PROGRAMS.launchctl, "bootstrap", SYSTEM_DOMAIN, boot.path]);
    if (!(await this.hasLauncher(definition))) await this.removeLauncher(definition);
  }

  /** why: the text goes to root through a pipe. A file staged where the user can write could be changed before root copies it, and a plist without `UserName` runs as root. */
  private async writeAsRoot(path: string, plist: string): Promise<void> {
    const owner = ["-o", "root", "-g", "wheel", "-m", "644"];
    await this.checkedSudo([ROOT_PROGRAMS.install, ...owner, "/dev/null", path]);
    await this.checkedSudo([ROOT_PROGRAMS.tee, path], plist);
  }

  private async removeAgent(
    definition: ServiceDefinition,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    await this.unload(this.domain(), definition.name, options);
    const { filesystem } = this.options;
    if (await filesystem.exists(definition.path)) await filesystem.rm(definition.path);
  }

  private async removeAtBoot(
    definition: ServiceDefinition,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    const { name, path } = this.atBoot(definition);
    await this.authorize(options?.approval);
    await this.unload(SYSTEM_DOMAIN, name, options);
    await this.checkedSudo([ROOT_PROGRAMS.rm, "-f", path]);
  }

  async uninstall(definition: ServiceDefinition, options?: ChangeOptions): Promise<void> {
    if (await this.isAtBoot(definition)) await this.removeAtBoot(definition, options);
    await this.removeAgent(definition, options);
    await this.removeLauncher(definition);
  }

  private async read(path: string): Promise<string | undefined> {
    const { filesystem } = this.options;
    return (await filesystem.exists(path)) ? filesystem.readFile(path) : undefined;
  }

  /** why: the job is looked for without its file too, because a load that hung may have gone through. */
  private async jobIn({ domain, name, path }: ServiceTarget): Promise<ServiceJob> {
    const printed = await this.launchctl(["print", `${domain}/${name}`]);
    return {
      domain,
      name,
      path,
      plist: await this.read(path),
      loaded: printed.code === 0,
      pid: printed.code === 0 ? JOB_PID_PATTERN.exec(printed.stdout)?.[1] : undefined,
    };
  }

  private async snapshot(definition: ServiceDefinition): Promise<ServiceSnapshot> {
    const agent = await this.jobIn({
      domain: this.domain(),
      name: definition.name,
      path: definition.path,
    });
    return {
      // why: a gateway has no service that starts at boot (ADR 0134 §1).
      jobs:
        definition.role === "worker"
          ? [await this.jobIn({ domain: SYSTEM_DOMAIN, ...this.atBoot(definition) }), agent]
          : [agent],
      serviceFile: await this.read(this.launcherOf(definition).serviceFile),
    };
  }

  async backup(definition: ServiceDefinition): Promise<ServiceBackup> {
    const before = await this.snapshot(definition);
    const installed = jobInUse(before.jobs);
    return {
      kind:
        installed === undefined ? "none" : installed.domain === SYSTEM_DOMAIN ? "boot" : "login",
      restore: (options) => this.restore(definition, before, options),
      remains: async () => remainsOf(before, await this.snapshot(definition)),
    };
  }

  /** why: each job by itself: with no `sudo` left the login service still comes back, and what root alone can undo is reported. */
  private async restore(
    definition: ServiceDefinition,
    before: ServiceSnapshot,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    const undos = undosOf(before, await this.snapshot(definition));
    const failures: unknown[] = [];
    const works = async (step: () => Promise<void>): Promise<boolean> => {
      try {
        await step();
        return true;
      } catch (error: unknown) {
        failures.push(error);
        return false;
      }
    };
    // why: launchd starts a job again whose hung process the launcher had to kill, so what it then reads must be old already. The write that counts comes below.
    await this.restoreServiceFile(definition, before).catch(() => undefined);
    const ended: JobUndo[] = [];
    for (const job of undos) {
      if (await works(() => this.endJob(job.is, job.undo, options))) ended.push(job);
    }
    // why: between the end of the new processes and the start of the old ones, which read it.
    const launcher = await works(() => this.restoreLauncher(definition, before));
    for (const { undo, was } of ended) {
      if (undo === "replace") {
        await works(() => this.restoreJob(was, launcher && was.loaded));
      } else if (launcher) await works(() => this.kickstart(was));
    }
    if (failures.length === 0) return;
    const { jobs } = await this.snapshot(definition);
    if (jobs.every(({ plist }) => plist === undefined)) await this.removeUnusedLauncher(definition);
    throw failures[0];
  }

  private async endJob(
    job: ServiceJob,
    undo: Undo,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    if (undo === "restart") {
      await this.terminate(job, options);
      return;
    }
    const { domain, loaded, name } = job;
    try {
      if (domain === SYSTEM_DOMAIN) await this.authorize(options?.approval);
      if (loaded) await this.unload(domain, name, options);
    } catch (error: unknown) {
      // why: a worker that only root can unload ends without root all the same, and must not run beside the one that comes back.
      await this.endForGood(job, options).catch(() => undefined);
      throw error;
    }
  }

  /** why: ADR 0134: the process is the user's own, also in the system domain. One that ends at SIGTERM exits with 0, and launchd starts it no more. The launcher kills a Node that hangs at its stop limit and exits with 137, and launchd then starts the job again (`KeepAlive`). Answers whether that is so. */
  private async terminate(
    { domain, name, pid }: ServiceJob,
    options: ChangeOptions | undefined,
  ): Promise<boolean> {
    if (pid === undefined) return false;
    const { clock } = this.options;
    const began = clock.now();
    await this.run("kill", ["-TERM", pid]);
    const target = `${domain}/${name}`;
    await this.stopped(name, options, async () => (await this.runningPid(target)) === pid);
    return clock.now() - began >= STOP_LIMIT_SECONDS * 1000;
  }

  /** why: for a job that nobody can unload: the process that launchd starts after a killed one is told to stop too, and that one does. */
  private async endForGood(job: ServiceJob, options: ChangeOptions | undefined): Promise<void> {
    if (!(await this.terminate(job, options))) return;
    const { clock } = this.options;
    const deadline = clock.now() + LAUNCHD_RESTART_LIMIT_MS;
    let pid: string | undefined;
    while (pid === undefined && clock.now() < deadline) {
      pid = await this.runningPid(`${job.domain}/${job.name}`);
      if (pid === undefined) await this.pause();
    }
    await this.terminate({ ...job, pid }, options);
  }

  private async kickstart({ domain, name }: ServiceTarget): Promise<void> {
    const args = ["kickstart", `${domain}/${name}`];
    const started = await this.launchctl(args);
    if (started.code !== 0) failure("launchctl", args, started);
  }

  private async restoreJob(
    { domain, name, path, plist }: ServiceJob,
    loads: boolean,
  ): Promise<void> {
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
    if (!loads) return;
    const args = ["bootstrap", domain, path];
    const result = system
      ? await this.sudo([ROOT_PROGRAMS.launchctl, ...args])
      : await this.launchctl(args);
    // why: launchd refuses the repeat of an interrupted load that went through.
    if (result.code !== 0 && !(await this.loaded(domain, name))) {
      failure(system ? "sudo -n launchctl" : "launchctl", args, result);
    }
  }

  private async restoreServiceFile(
    definition: ServiceDefinition,
    { serviceFile: text }: ServiceSnapshot,
  ): Promise<void> {
    const { folder, serviceFile } = this.launcherOf(definition);
    if (text === undefined || (await this.read(serviceFile)) === text) return;
    await this.options.filesystem.mkdirp(folder, { mode: DATA_DIRECTORY_MODE });
    await this.options.filesystem.writeFileAtomic(serviceFile, text, { mode: 0o600 });
  }

  private async restoreLauncher(
    definition: ServiceDefinition,
    before: ServiceSnapshot,
  ): Promise<void> {
    const { filesystem } = this.options;
    const paths = this.launcherOf(definition);
    const installed = before.jobs.find(({ plist }) => plist !== undefined);
    if (before.serviceFile === undefined || installed === undefined) {
      await this.removeUnusedLauncher(definition);
      return;
    }
    await this.restoreServiceFile(definition, before);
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
    const target = await this.inUse(definition);
    await this.refreshLauncher(definition);
    await this.waitForEndingJob(definition, `${target.domain}/${target.name}`);
    await this.kickstart(target);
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
