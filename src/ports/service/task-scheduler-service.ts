// why: ADR 0086: on Windows the service is a logon task, which shares only its calls with the other systems.
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { savedInTask, type SavedDaemon } from "./saved-daemon.js";
import { ensureLog, failure, SERVICE_CALL_TIMEOUT_MS, xmlText } from "./service-calls.js";
import type {
  InstalledService,
  ServiceDefinition,
  ServiceManager,
  ServiceState,
  StartChoices,
} from "./service-manager.js";
import { type ServiceBackup, ServiceFailedError } from "./service-restore.js";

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
      timeoutMs: SERVICE_CALL_TIMEOUT_MS,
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

  /**
   * why: `schtasks` exits with 1 for a task that is not there and for every other failure, and only
   * its translated text tells which. The list of all tasks tells it in every language: it exits
   * with 0 and names each task. A task that is there and cannot be read is refused, because a change
   * that failed after it would take the user's own task for the new one.
   */
  private async taskOf(definition: ServiceDefinition): Promise<string | undefined> {
    const queried = await this.query(definition);
    if (queried.code === 0) return queried.stdout;
    const list = "chcp 65001 >nul && schtasks /query /fo csv /nh";
    const listed = await this.run("cmd.exe", ["/d", "/c", list]);
    const named = `"${definition.path}"`.toLowerCase();
    if (listed.code === 0 && !listed.stdout.toLowerCase().includes(named)) return undefined;
    throw new ServiceFailedError(
      `Cannot tell whether the task ${definition.name} is there: schtasks /query failed: ${queried.stderr.split("\n")[0]?.trim() ?? ""}`,
    );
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

  async stage(): Promise<void> {
    // why: the daemon outlives its task, so nothing starts another one before `install`.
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
    const before = await this.taskOf(definition);
    return {
      kind: before === undefined ? "none" : "login",
      restore: async () => {
        const now = await this.taskOf(definition);
        if (before === undefined) {
          if (now !== undefined) await this.uninstall(definition);
        } else if (now !== before) {
          await this.register(definition, before.replace(/^\uFEFF/, "").trimStart());
        }
      },
      remains: async () => {
        const now = await this.taskOf(definition);
        if (now === undefined) return { remains: "gone" };
        return { remains: now === before ? "not-loaded" : "new" };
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
