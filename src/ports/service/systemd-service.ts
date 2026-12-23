// why: on Linux the service is a systemd user unit, which shares only its calls with the other systems.
import { dirname } from "node:path";

import { errorMessage } from "../../shared/error-message/index.js";
import type { Clock } from "../clock/index.js";
import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { savedInUnit, type SavedDaemon } from "./saved-daemon.js";
import { ensureLog, failure, SERVICE_CALL_TIMEOUT_MS, waitForStop } from "./service-calls.js";
import type {
  ChangeOptions,
  InstalledService,
  ServiceDefinition,
  ServiceManager,
  ServiceState,
  StartChoices,
} from "./service-manager.js";
import { type ServiceBackup, ServiceFailedError } from "./service-restore.js";

const STOP_LIMIT_SECONDS = 300;
// why: longer than the limit after which systemd kills the daemon itself.
const STOP_WAIT_SECONDS = STOP_LIMIT_SECONDS + 30;
const RUNNING_STATES = ["active", "activating", "deactivating", "reloading"];

export interface SystemdServiceManagerOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly clock: Clock;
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
  /** why: a first unit systemd was never told to run has no worker to stop, so its file goes even with no user bus to ask. */
  #toldToRun = false;

  constructor(private readonly options: SystemdServiceManagerOptions) {}

  private async systemctl(args: readonly string[]): Promise<ProcessResult> {
    const userArgs = ["--user", ...args];
    let result: ProcessResult;
    try {
      result = await this.options.runner.run("systemctl", userArgs, {
        timeoutMs: SERVICE_CALL_TIMEOUT_MS,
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
    const loaded = await this.enabled(definition).catch(() => false);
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

  async stage(): Promise<void> {
    // why: a start that comes between reads the unit systemd has loaded, which only `install` changes.
  }

  /** why: systemd prints the state of a unit whatever its exit code, so no word at all is no answer, and never "disabled" or "stopped". */
  private async asked(query: "is-active" | "is-enabled", name: string): Promise<string> {
    const args = [query, `${name}.service`];
    const result = await this.systemctl(args);
    const answer = result.stdout.trim();
    return answer === "" ? failure("systemctl", ["--user", ...args], result) : answer;
  }

  private async enabled({ name }: ServiceDefinition): Promise<boolean> {
    return (await this.asked("is-enabled", name)) === "enabled";
  }

  private async unit({ path }: ServiceDefinition): Promise<string | undefined> {
    const { filesystem } = this.options;
    return (await filesystem.exists(path)) ? filesystem.readFile(path) : undefined;
  }

  /** why: a call may take 10 s and a stop 300 s, so systemd is only asked to stop, and the wait is here. */
  private async stopUnit(
    { name }: ServiceDefinition,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    const { clock } = this.options;
    const runs = async (): Promise<boolean> =>
      RUNNING_STATES.includes(await this.asked("is-active", name));
    if (!(await runs())) return;
    await this.checked(["stop", "--no-block", `${name}.service`]);
    const wait = { clock, limitSeconds: STOP_WAIT_SECONDS, name: `${name}.service` };
    await waitForStop({ ...wait, onWait: options?.onWait }, () =>
      // why: one call that fails says nothing of the stop, which goes on until its limit.
      runs().catch(() => true),
    );
  }

  async backup(definition: ServiceDefinition): Promise<ServiceBackup> {
    const text = await this.unit(definition);
    if (text === undefined) {
      return {
        kind: "none",
        restore: async (options) => {
          if ((await this.unit(definition)) !== undefined) await this.takeAway(definition, options);
        },
        remains: async () => ({ remains: "new" }),
      };
    }
    const enabled = await this.enabled(definition);
    return {
      kind: "login",
      restore: (options) => this.restore(definition, text, enabled, options),
      remains: async () => {
        const now = await this.unit(definition);
        if (now === undefined) return { remains: "gone" };
        return { remains: now === text ? "not-loaded" : "new" };
      },
    };
  }

  private async takeAway(
    definition: ServiceDefinition,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    if (this.#toldToRun) await this.stopUnit(definition, options);
    // why: the start that failed may have left the unit enabled or not, and only its file must go.
    await this.systemctl(["disable", `${definition.name}.service`]).catch(() => undefined);
    await this.options.filesystem.rm(definition.path);
    await this.systemctl(["daemon-reload"]).catch(() => undefined);
  }

  private async restore(
    definition: ServiceDefinition,
    text: string,
    enabled: boolean,
    options: ChangeOptions | undefined,
  ): Promise<void> {
    const unit = `${definition.name}.service`;
    const same = (await this.unit(definition)) === text;
    // why: with no answer the state is set again, which changes nothing when it was right.
    const now = await this.enabled(definition).catch(() => undefined);
    if (same && enabled === now) return;
    if (!same) {
      await this.options.filesystem.writeFileAtomic(definition.path, text);
      await this.checked(["daemon-reload"]);
      // why: `enable --now` does nothing to a unit that runs, so a worker that hangs with the new values would go on.
      await this.stopUnit(definition, options);
    }
    await this.checked(enabled ? ["enable", "--now", unit] : ["disable", unit]);
  }

  async install(definition: ServiceDefinition): Promise<InstalledService> {
    const { filesystem } = this.options;
    await ensureLog(filesystem, definition.logPath);
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, unitFor(definition));
    await this.checked(["daemon-reload"]);
    this.#toldToRun = true;
    await this.checked(["enable", "--now", `${definition.name}.service`]);
    return { name: definition.name, path: definition.path };
  }

  async uninstall(definition: ServiceDefinition): Promise<void> {
    await this.checked(["disable", "--now", `${definition.name}.service`]);
    await this.options.filesystem.rm(definition.path);
    await this.checked(["daemon-reload"]);
  }

  async start(definition: ServiceDefinition): Promise<void> {
    await this.checked(["start", `${definition.name}.service`]);
  }
}
