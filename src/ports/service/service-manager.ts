import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, posix } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import { DATA_DIRECTORY_MODE, type DaemonRole } from "./paths.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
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

export interface ServiceInstallOptions {
  readonly atBoot?: AtBootAccount;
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
  /** why: #2788: the Node the installed service runs, read with the worker stopped; `undefined` when the file, the program or its answer cannot be read, so a check that cannot run never fails a status. */
  nodeVersion(definition: ServiceDefinition): Promise<string | undefined>;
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
  uninstall(definition: ServiceDefinition): Promise<void>;
  start(definition: ServiceDefinition): Promise<void>;
}

export interface FakeServiceManagerOptions {
  readonly manager?: ServiceManagerName;
  readonly state?: ServiceState;
  readonly nodeVersion?: string;
  readonly onPrepare?: (
    change: "install" | "uninstall",
    options?: ServiceInstallOptions,
  ) => Promise<void> | void;
  readonly onInstall?: (definition: ServiceDefinition) => Promise<void> | void;
  readonly onStart?: (definition: ServiceDefinition) => Promise<void> | void;
}

export class FakeServiceManager implements ServiceManager {
  readonly manager: ServiceManagerName;
  readonly installs: ServiceDefinition[] = [];
  readonly installOptions: (ServiceInstallOptions | undefined)[] = [];
  readonly uninstalls: ServiceDefinition[] = [];
  readonly starts: ServiceDefinition[] = [];
  current: ServiceState;

  constructor(private readonly options: FakeServiceManagerOptions = {}) {
    this.manager = options.manager ?? "launchd";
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

export interface LaunchdServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly uid: number;
}

const LAUNCHCTL_TIMEOUT_MS = 10_000;
const STOP_LIMIT_SECONDS = 300;
const ENV_PROGRAM = "/usr/bin/env";

function xmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

interface PlistAccount extends AtBootAccount {
  readonly group: string;
}

function plistFor(definition: ServiceDefinition, account?: PlistAccount): string {
  // why: `env` reads an argument holding `=` as a variable to set, not as the program, so such a Node path runs directly.
  const program = definition.command.includes("=") ? [] : [ENV_PROGRAM];
  const strings = (values: readonly string[]): string =>
    values.map((value) => `    <string>${xmlText(value)}</string>`).join("\n");
  const environment =
    account === undefined
      ? definition.environment
      : { ...definition.environment, HOME: account.home, USER: account.user };
  const variables = Object.entries(environment)
    .map(([key, value]) => `    <key>${xmlText(key)}</key>\n    <string>${xmlText(value)}</string>`)
    .join("\n");
  // why: ADR 0134 §1: a LaunchDaemon without these would run the daemon as root.
  const runAs =
    account === undefined
      ? ""
      : `  <key>UserName</key>\n  <string>${xmlText(account.user)}</string>\n  <key>GroupName</key>\n  <string>${xmlText(account.group)}</string>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlText(definition.name)}</string>
${runAs}  <key>ProgramArguments</key>
  <array>
${strings([...program, definition.command, ...definition.args])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>${String(STOP_LIMIT_SECONDS)}</integer>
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

/** why: #2788: the program launchd runs is the first argument, or the one after the `env` prefix `plistFor` adds. */
function savedProgram(json: string): string | undefined {
  return savedPaths(json)[0];
}

const NODE_VERSION_PATTERN = /^v(\d+\.\d+\.\d+)\s*$/;
const NODE_VERSION_TIMEOUT_MS = 5_000;

export class ServiceFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceFailedError";
  }
}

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
    options: { readonly timeoutMs?: number; readonly keepsTerminal?: true } = {},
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
  private sudo(args: readonly string[]): Promise<ProcessResult> {
    return this.run("sudo", ["-n", ...args], { keepsTerminal: true });
  }

  private async checkedSudo(args: readonly string[]): Promise<void> {
    const result = await this.sudo(args);
    if (result.code !== 0) failure("sudo", ["-n", ...args], result);
  }

  /** why: ADR 0134 §2: the one step that may ask for the password, on the terminal; it asks nothing while an earlier approval holds. */
  private async authorize(): Promise<void> {
    const result = await this.run("sudo", ["-v"], {
      timeoutMs: SUDO_PROMPT_TIMEOUT_MS,
      keepsTerminal: true,
    });
    if (result.code !== 0) failure("sudo", ["-v"], result);
    // why: a Mac whose sudo keeps no approval passes the prompt and then refuses every `-n` step, after the daemon stopped.
    if ((await this.sudo(["true"])).code !== 0) {
      throw new ServiceFailedError(
        "sudo took the password but does not remember it on this Mac (its timestamp_timeout may be 0), and this change needs it for several steps",
      );
    }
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
      const state = await this.stateOf(boot.name, boot.path, SYSTEM_DOMAIN);
      return { ...state, name: boot.name, atBoot: true };
    }
    if (!(await this.options.filesystem.exists(definition.path))) return { state: "not-installed" };
    return this.stateOf(definition.name, definition.path, this.domain());
  }

  private async missingPaths(path: string): Promise<string[]> {
    const convertArgs = ["-convert", "json", "-o", "-", path];
    const converted = await this.run("plutil", convertArgs);
    if (converted.code !== 0) failure("plutil", convertArgs, converted);
    const missing: string[] = [];
    for (const saved of savedPaths(converted.stdout)) {
      if (!(await this.options.filesystem.exists(saved))) missing.push(saved);
    }
    return missing;
  }

  private async loaded(domain: string, name?: string): Promise<boolean> {
    // why: printing a job of the system domain needs no root, so status asks for no password.
    const target = name === undefined ? domain : `${domain}/${name}`;
    return (await this.launchctl(["print", target])).code === 0;
  }

  private async stateOf(
    name: string,
    path: string,
    domain: string,
  ): Promise<Exclude<ServiceState, { readonly state: "not-installed" }>> {
    const missing = await this.missingPaths(path);
    if (missing.length > 0) return { state: "broken", path, missing };
    return { state: (await this.loaded(domain, name)) ? "installed" : "not-loaded", path };
  }

  async nodeVersion(definition: ServiceDefinition): Promise<string | undefined> {
    try {
      const path = (await this.isAtBoot(definition))
        ? this.atBoot(definition).path
        : definition.path;
      if (!(await this.options.filesystem.exists(path))) return undefined;
      const converted = await this.run("plutil", ["-convert", "json", "-o", "-", path]);
      if (converted.code !== 0) return undefined;
      const program = savedProgram(converted.stdout);
      if (program === undefined) return undefined;
      // why: with the caller's NODE_OPTIONS an older Node can refuse a flag it does not know, and
      // the service never runs with them.
      const answer = await this.options.runner.run(program, ["--version"], {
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
    if (change === "install" && options?.atBoot !== undefined) {
      if (await this.isInstalledAsIs(definition, options.atBoot)) return;
      await this.authorize();
      return;
    }
    if (change === "install" && !(await this.loaded(this.domain()))) {
      const other =
        definition.role === "worker"
          ? ", or install a service that starts at boot: simlock daemon install --at-boot"
          : "";
      throw new ServiceFailedError(
        `Nobody is logged in at the screen as this user, so the login service cannot start. Log in there${other}.`,
      );
    }
    if (await this.isAtBoot(definition)) await this.authorize();
  }

  async install(
    definition: ServiceDefinition,
    options?: ServiceInstallOptions,
  ): Promise<InstalledService> {
    if (options?.atBoot !== undefined) {
      await this.installAtBoot(definition, options.atBoot);
      return this.atBoot(definition);
    }
    // why: ADR 0134 §3: one service per role and home, so the LaunchDaemon goes before the agent comes.
    if (await this.isAtBoot(definition)) await this.removeAtBoot(definition);
    const { filesystem } = this.options;
    await this.launchctl(["bootout", `${this.domain()}/${definition.name}`]);
    await ensureLog(filesystem, definition.logPath);
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, plistFor(definition));
    const bootstrapArgs = ["bootstrap", this.domain(), definition.path];
    let loaded: ProcessResult | undefined;
    try {
      loaded = await this.launchctl(bootstrapArgs);
    } finally {
      if (loaded?.code !== 0) await filesystem.rm(definition.path);
    }
    if (loaded.code !== 0) failure("launchctl", bootstrapArgs, loaded);
    return { name: definition.name, path: definition.path };
  }

  private async atBootPlist(
    definition: ServiceDefinition,
    account: AtBootAccount,
  ): Promise<string> {
    const groupArgs = ["-gn", account.user];
    const group = await this.run("id", groupArgs);
    if (group.code !== 0) failure("id", groupArgs, group);
    const { name } = this.atBoot(definition);
    return plistFor({ ...definition, name }, { ...account, group: group.stdout.trim() });
  }

  /** why: ADR 0134 §3: an install that would write the plist that is there and loaded needs no root, so it asks for no password. */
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
  ): Promise<void> {
    if (await this.isInstalledAsIs(definition, account)) {
      await this.removeAgent(definition);
      return;
    }
    const { filesystem } = this.options;
    const boot = this.atBoot(definition);
    const plist = await this.atBootPlist(definition, account);
    await this.authorize();
    // why: ADR 0134 §3: the agent would start a second daemon at the next login.
    await this.removeAgent(definition);
    await this.sudo(["launchctl", "bootout", `${SYSTEM_DOMAIN}/${boot.name}`]);
    await ensureLog(filesystem, definition.logPath);
    const staged = join(dirname(definition.logPath), "service-boot.plist");
    await filesystem.writeFileAtomic(staged, plist, { mode: 0o600 });
    try {
      await this.checkedSudo([
        "install",
        "-o",
        "root",
        "-g",
        "wheel",
        "-m",
        "644",
        staged,
        boot.path,
      ]);
    } finally {
      await filesystem.rm(staged);
    }
    const bootstrapArgs = ["launchctl", "bootstrap", SYSTEM_DOMAIN, boot.path];
    let loaded: ProcessResult | undefined;
    try {
      loaded = await this.sudo(bootstrapArgs);
    } finally {
      // why: a load that failed or hung leaves no file behind, which would start a worker at the next boot.
      if (loaded?.code !== 0) await this.sudo(["rm", "-f", boot.path]);
    }
    if (loaded.code !== 0) failure("sudo", ["-n", ...bootstrapArgs], loaded);
  }

  private async removeAgent(definition: ServiceDefinition): Promise<void> {
    await this.launchctl(["bootout", `${this.domain()}/${definition.name}`]);
    const { filesystem } = this.options;
    if (await filesystem.exists(definition.path)) await filesystem.rm(definition.path);
  }

  private async removeAtBoot(definition: ServiceDefinition): Promise<void> {
    const { name, path } = this.atBoot(definition);
    await this.authorize();
    await this.sudo(["launchctl", "bootout", `${SYSTEM_DOMAIN}/${name}`]);
    await this.checkedSudo(["rm", "-f", path]);
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    if (await this.isAtBoot(definition)) await this.removeAtBoot(definition);
    await this.removeAgent(definition);
  }

  async start(definition: ServiceDefinition): Promise<void> {
    // why: ADR 0134 §4: launchd lets the user a LaunchDaemon runs as start it, so no start asks for root.
    const target = (await this.isAtBoot(definition))
      ? `${SYSTEM_DOMAIN}/${this.atBoot(definition).name}`
      : `${this.domain()}/${definition.name}`;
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
    const enabled = await this.systemctl(["is-enabled", `${definition.name}.service`]).catch(
      () => undefined,
    );
    const loaded = enabled?.code === 0 && enabled.stdout.trim() === "enabled";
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
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, unitFor(definition));
    try {
      await this.checked(["daemon-reload"]);
      await this.checked(["enable", "--now", `${definition.name}.service`]);
    } catch (error: unknown) {
      await filesystem.rm(definition.path);
      throw error;
    }
    return { name: definition.name, path: definition.path };
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    await this.checked(["disable", "--now", `${definition.name}.service`]);
    const { filesystem } = this.options;
    const text = await filesystem.readFile(definition.path);
    await filesystem.rm(definition.path);
    try {
      await this.checked(["daemon-reload"]);
    } catch (error: unknown) {
      await filesystem.writeFileAtomic(definition.path, text);
      throw error;
    }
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
    const args = xmlUnescape(/<Arguments>([\s\S]*?)<\/Arguments>/.exec(xml)?.[1] ?? "");
    const saved = /--headless\s+"([^"]*)"\s+"([^"]*)"/.exec(args);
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

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    // why: plain schtasks writes the OEM code page, which garbles a non-ASCII path.
    const queried = await this.run("cmd.exe", [
      "/d",
      "/c",
      `chcp 65001 >nul && schtasks /query /tn ${definition.name} /xml`,
    ]);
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
    const xmlPath = join(dirname(definition.logPath), "service-task.xml");
    const xml = taskXml({
      definition,
      sid,
      installId: randomUUID(),
      systemRoot: this.options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows",
    });
    await filesystem.writeFileAtomic(xmlPath, `\uFEFF${xml}`, { encoding: "utf16le" });
    try {
      await this.run("schtasks", ["/end", "/tn", definition.name]);
      await this.checked("schtasks", ["/create", "/tn", definition.name, "/xml", xmlPath, "/f"]);
    } finally {
      await filesystem.rm(xmlPath);
    }
    return { name: definition.name, path: definition.path };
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
  },
): ServiceManager | undefined {
  if (platform === "linux") return new SystemdServiceManager(dependencies);
  if (platform === "win32") return new TaskSchedulerServiceManager(dependencies);
  return platform === "darwin" ? new LaunchdServiceManager(dependencies) : undefined;
}
