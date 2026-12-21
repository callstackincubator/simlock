import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, posix } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import { DATA_DIRECTORY_MODE, type DaemonRole } from "./paths.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
export type ServiceManagerName = "launchd" | "systemd" | "task-scheduler";

/** why: ADR 0134 §5: `atBoot` marks a macOS worker's LaunchDaemon, which the status line names apart from the LaunchAgent. */
export type ServiceState =
  | { readonly state: "not-installed" }
  | { readonly state: "installed" | "not-loaded"; readonly path: string; readonly atBoot?: true }
  | {
      readonly state: "broken";
      readonly path: string;
      readonly missing: readonly string[];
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
  /** why: ADR 0134 §1: on macOS, where `install --at-boot` writes the LaunchDaemon; launchd only. */
  readonly bootPath?: string;
}

/** why: ADR 0134 §1: the account a LaunchDaemon runs as, so the daemon has the worker's home and not root's. */
export interface AtBootAccount {
  readonly user: string;
  readonly home: string;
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

const LAUNCH_DAEMONS = "/Library/LaunchDaemons";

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
    ...(manager === "launchd" ? { bootPath: posix.join(LAUNCH_DAEMONS, `${name}.plist`) } : {}),
  };
}

export interface ServiceManager {
  readonly manager: ServiceManagerName;
  state(definition: ServiceDefinition): Promise<ServiceState>;
  install(definition: ServiceDefinition, options?: ServiceInstallOptions): Promise<void>;
  uninstall(definition: ServiceDefinition): Promise<void>;
  start(definition: ServiceDefinition): Promise<void>;
}

export interface FakeServiceManagerOptions {
  readonly manager?: ServiceManagerName;
  readonly state?: ServiceState;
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

  async install(definition: ServiceDefinition, options?: ServiceInstallOptions): Promise<void> {
    this.installs.push(definition);
    this.installOptions.push(options);
    this.current =
      options?.atBoot === undefined
        ? { state: "installed", path: definition.path }
        : { state: "installed", path: definition.bootPath ?? definition.path, atBoot: true };
    await this.options.onInstall?.(definition);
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
    timeoutMs = LAUNCHCTL_TIMEOUT_MS,
  ): Promise<ProcessResult> {
    const result = await this.options.runner.run(command, args, { timeoutMs });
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

  /** why: ADR 0134 §2 and §4: every root step is `sudo -n`, so none of them waits on a password prompt. */
  private sudo(args: readonly string[]): Promise<ProcessResult> {
    return this.run("sudo", ["-n", ...args]);
  }

  private async checkedSudo(args: readonly string[]): Promise<void> {
    const result = await this.sudo(args);
    if (result.code !== 0) failure("sudo", ["-n", ...args], result);
  }

  /** why: ADR 0134 §2: the one step that may ask for the password, on the terminal, before the `sudo -n` steps that follow. */
  private async authorize(): Promise<void> {
    const result = await this.run("sudo", ["-v"], SUDO_PROMPT_TIMEOUT_MS);
    if (result.code !== 0) failure("sudo", ["-v"], result);
  }

  private async atBoot(definition: ServiceDefinition): Promise<string | undefined> {
    const { bootPath } = definition;
    if (bootPath === undefined) return undefined;
    return (await this.options.filesystem.exists(bootPath)) ? bootPath : undefined;
  }

  async state(definition: ServiceDefinition): Promise<ServiceState> {
    const bootPath = await this.atBoot(definition);
    if (bootPath !== undefined) {
      return this.stateOf(definition.name, bootPath, SYSTEM_DOMAIN, { atBoot: true });
    }
    if (!(await this.options.filesystem.exists(definition.path))) return { state: "not-installed" };
    return this.stateOf(definition.name, definition.path, this.domain(), {});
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

  private async stateOf(
    name: string,
    path: string,
    domain: string,
    kind: { readonly atBoot?: true },
  ): Promise<ServiceState> {
    const missing = await this.missingPaths(path);
    if (missing.length > 0) return { state: "broken", path, missing, ...kind };
    // why: printing a job of the system domain needs no root, so status asks for no password.
    const printed = await this.launchctl(["print", `${domain}/${name}`]);
    return { state: printed.code === 0 ? "installed" : "not-loaded", path, ...kind };
  }

  async install(definition: ServiceDefinition, options?: ServiceInstallOptions): Promise<void> {
    if (options?.atBoot !== undefined) {
      await this.installAtBoot(definition, options.atBoot);
      return;
    }
    // why: ADR 0134 §3: one service per role and home, so the LaunchDaemon goes before the agent comes.
    if ((await this.atBoot(definition)) !== undefined) await this.removeAtBoot(definition);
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
  }

  private async installAtBoot(
    definition: ServiceDefinition,
    account: AtBootAccount,
  ): Promise<void> {
    const { filesystem } = this.options;
    const { bootPath } = definition;
    if (bootPath === undefined)
      throw new ServiceFailedError("This service has no LaunchDaemon path");
    await this.authorize();
    const groupArgs = ["-gn", account.user];
    const group = await this.run("id", groupArgs);
    if (group.code !== 0) failure("id", groupArgs, group);
    // why: ADR 0134 §3: the agent would start a second daemon at the next login.
    await this.removeAgent(definition);
    await this.sudo(["launchctl", "bootout", `${SYSTEM_DOMAIN}/${definition.name}`]);
    await ensureLog(filesystem, definition.logPath);
    const staged = join(dirname(definition.logPath), "service-boot.plist");
    await filesystem.writeFileAtomic(
      staged,
      plistFor(definition, { ...account, group: group.stdout.trim() }),
      { mode: 0o600 },
    );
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
        bootPath,
      ]);
    } finally {
      await filesystem.rm(staged);
    }
    const bootstrapArgs = ["launchctl", "bootstrap", SYSTEM_DOMAIN, bootPath];
    const loaded = await this.sudo(bootstrapArgs);
    if (loaded.code !== 0) {
      await this.sudo(["rm", "-f", bootPath]);
      failure("sudo", ["-n", ...bootstrapArgs], loaded);
    }
  }

  private async removeAgent(definition: ServiceDefinition): Promise<void> {
    await this.launchctl(["bootout", `${this.domain()}/${definition.name}`]);
    const { filesystem } = this.options;
    if (await filesystem.exists(definition.path)) await filesystem.rm(definition.path);
  }

  private async removeAtBoot(definition: ServiceDefinition): Promise<void> {
    const { bootPath } = definition;
    if (bootPath === undefined) return;
    await this.authorize();
    await this.sudo(["launchctl", "bootout", `${SYSTEM_DOMAIN}/${definition.name}`]);
    await this.checkedSudo(["rm", "-f", bootPath]);
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    if ((await this.atBoot(definition)) !== undefined) await this.removeAtBoot(definition);
    await this.removeAgent(definition);
  }

  async start(definition: ServiceDefinition): Promise<void> {
    if ((await this.atBoot(definition)) === undefined) {
      const args = ["kickstart", `${this.domain()}/${definition.name}`];
      const started = await this.launchctl(args);
      if (started.code !== 0) failure("launchctl", args, started);
      return;
    }
    const target = `${SYSTEM_DOMAIN}/${definition.name}`;
    const started = await this.sudo(["launchctl", "kickstart", target]);
    if (started.code !== 0) {
      // why: ADR 0134 §4: no daemon is spawned beside a loaded LaunchDaemon, so the operator gets the command that starts it.
      const reason = started.stderr.split("\n")[0] ?? "";
      throw new ServiceFailedError(
        `sudo -n launchctl kickstart ${target} failed: ${reason}. Start it with: sudo launchctl kickstart ${target}`,
      );
    }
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

  async install(definition: ServiceDefinition): Promise<void> {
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

  async install(definition: ServiceDefinition): Promise<void> {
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
