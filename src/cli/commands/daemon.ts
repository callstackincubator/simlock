import { asDaemonRefusal, UsageError } from "../errors.js";
import { connectDaemonClient } from "../connect.js";
import { escapeControl, escapeControlLines } from "../escape.js";
import { callRunningDaemon } from "../daemon-call.js";
import { awaitRestart, readRestartRecord } from "../daemon-restart.js";
import {
  atBootAccount,
  installService,
  outlivesDaemon,
  refuseWhileUpdating,
  serviceAccess,
  startDaemon,
  stopRunningDaemon,
  uninstallService,
  userForHint,
  type RunningUpdate,
  type ServiceAccess,
} from "../daemon-service.js";
import { followUp } from "../follow-up.js";
import { commandArgs, isHelp, subcommand, writeResult } from "../args.js";
import { consoleLines, formatStatus, serviceLine, type ServiceReport } from "../format.js";
import { nameOf, nodeWarningLine, serviceNode } from "../service-node.js";
import type { SimlockAdminClient, StatusGetOutput } from "../../admin/index.js";
import type { ServiceDefinition } from "../../ports/service/index.js";
import type { CommandContext } from "../tree.js";
import type { RestartRecord } from "../../updater/index.js";

const RESTART_LOST_MESSAGES = {
  timeout: "The daemon did not answer in 30 s. It may still restart.",
  closed: "The daemon closed the connection. It may still restart.",
};

/** why: ADR 0134 §3: a flag picks the kind of service; without one install keeps the kind that is there. */
async function wantsAtBoot(
  access: ServiceAccess,
  service: ServiceDefinition,
  flags: { readonly atBoot: boolean; readonly atLogin: boolean },
): Promise<boolean> {
  if (flags.atBoot && flags.atLogin) throw new UsageError("Pass --at-boot or --at-login, not both");
  if (flags.atLogin && access.manager.manager !== "launchd") {
    throw new UsageError("--at-login is supported on macOS only");
  }
  if (flags.atBoot || flags.atLogin) return flags.atBoot;
  return access.manager.isAtBoot(service);
}

async function serviceReport(
  environment: CommandContext["environment"],
): Promise<ServiceReport | undefined> {
  const { service } = environment;
  if (service?.manager === undefined) return undefined;
  const definition = await service.definition();
  const state = await service.manager.state(definition);
  const node = state.state === "not-installed" ? undefined : await serviceNode(service, definition);
  return {
    ...state,
    manager: service.manager.manager,
    name: nameOf(state, definition),
    ...(node === undefined ? {} : { nodeVersion: node.version }),
    ...(node?.outdated === undefined ? {} : { outdatedNode: node.outdated }),
  };
}

type DaemonRead =
  | { readonly status: StatusGetOutput | undefined }
  | { readonly refusal: { readonly code: string; readonly message: string } };

/** why: only a refusal or an absent daemon is an answer; any other connect failure is thrown, never read as stopped (#2559). */
async function readDaemonStatus(
  environment: CommandContext["environment"],
  token: string | undefined,
): Promise<DaemonRead> {
  try {
    const client = await connectDaemonClient(environment, token, { launch: false });
    try {
      return { status: await client.getStatus() };
    } finally {
      await client.close();
    }
  } catch (error: unknown) {
    const refusal = (await asDaemonRefusal(error)) as
      | { readonly code: string; readonly message: string }
      | undefined;
    if (refusal !== undefined) return { refusal };
    if (!(await environment.isDaemonAbsent(error))) throw error;
    return { status: undefined };
  }
}

/** why: the service lookup sits outside the connect `try`, so a failed manager call is not read as a stopped daemon. */
async function daemonStatus(context: CommandContext, json: boolean): Promise<number> {
  const { environment, token } = context;
  const write = (value: string): void => {
    environment.stdout.write(value);
  };
  const read = await readDaemonStatus(environment, token);
  if ("refusal" in read) {
    const { refusal } = read;
    if (json) {
      writeResult(write, {
        status: "handshake-refused",
        error: { code: refusal.code, message: refusal.message },
      });
    } else {
      write(
        `Daemon handshake refused: ${escapeControl(refusal.code)}: ${escapeControl(refusal.message)}\n`,
      );
    }
    return 1;
  }
  const { status } = read;
  const service = await serviceReport(environment);
  if (json) {
    writeResult(write, {
      ...(status ?? { status: "stopped" }),
      ...(service === undefined ? {} : { service }),
    });
    return 0;
  }
  write(
    status === undefined
      ? `${stoppedLine(environment)}\n`
      : `${formatStatus(status, environment.clock.now())}\n`,
  );
  if (service !== undefined) {
    const { daemonCommand } = await import("../../ports/service/index.js");
    const install = daemonCommand(environment.daemonHome.role, "install");
    write(`${serviceLine(service, install)}\n`);
    if (service.outdatedNode !== undefined) {
      write(`${nodeWarningLine(service.name, service.outdatedNode, install)}\n`);
    }
  }
  return 0;
}

function stoppedLine(environment: CommandContext["environment"]): string {
  return environment.daemonHome.role === "gateway" ? "Gateway not running" : "Daemon stopped";
}

function notRunning(environment: CommandContext["environment"]): string {
  return environment.daemonHome.role === "gateway" ? "Gateway not running" : "Daemon not running";
}

/** why: a stop ends an update that waits for leases (ADR 0042 §6), and no other. A daemon started again during the install knows of none, so then the updater itself is looked for; the stop is done by then, so a failed look says nothing. */
async function updateNotice(
  environment: CommandContext["environment"],
  update: RunningUpdate,
): Promise<string> {
  const known = outlivesDaemon(update);
  const running = known ? update : await environment.service?.updater?.().catch(() => undefined);
  if (running === undefined) return "";
  const stage = known ? (update.stage === "installing" ? "installing" : "installed") : "running";
  return `An update to ${escapeControl(running.to)} is ${stage} and will start the daemon again.\n`;
}

function runningLines(status: StatusGetOutput): string {
  return `${["Daemon running", ...consoleLines(status.daemon)].join("\n")}\n`;
}

/** why: a restart that already runs leaves a time with no daemon, or with one that refuses because it stops; the command then waits for that restart, with no connection to it. `undefined` when no daemon runs and none is to come. */
async function askForRestart(
  context: CommandContext,
  before: RestartRecord | undefined,
): Promise<{ readonly asked?: SimlockAdminClient } | undefined> {
  let refusal: unknown;
  try {
    const asked = await callRunningDaemon(
      context,
      RESTART_LOST_MESSAGES,
      async (client) => {
        await client.restartDaemon();
        return client;
      },
      { keepOpen: true },
    );
    if (asked !== undefined) return { asked };
  } catch (error: unknown) {
    if (!(await isLeaving(error))) throw error;
    refusal = error;
  }
  if (before?.live === true || (await readRestartRecord(context))?.live === true) return {};
  if (refusal !== undefined) throw refusal;
  return undefined;
}

async function isLeaving(error: unknown): Promise<boolean> {
  const { isSimlockError } = await import("../../contract/errors/index.js");
  return (
    isSimlockError(error) &&
    (error.code === "DAEMON_STOPPING" || error.code === "DAEMON_CONNECTION_LOST")
  );
}

/** why: Ctrl-C ends the command before the daemon is known to run, so it fails: what a script runs next must not take the daemon for back. */
async function restartDaemon(
  context: CommandContext,
  json: boolean,
  onRestart: (() => void) | undefined,
): Promise<number> {
  const { environment } = context;
  const write = (value: string): void => {
    environment.stdout.write(value);
  };
  const say = (line: string): void => {
    if (!json) write(`${line}\n`);
  };
  const before = await readRestartRecord(context);
  const begun = await askForRestart(context, before);
  if (begun === undefined) {
    if (json) writeResult(write, { status: "not-running" });
    say(notRunning(environment));
    return 0;
  }
  const { asked } = begun;
  if (asked === undefined) onRestart?.();
  else say("Daemon restarting");
  const restarted = await awaitRestart(context, asked, before, say);
  if (restarted.interrupted) {
    if (json) writeResult(write, { status: "restarting" });
    say(
      `Stopped waiting. The restart goes on; run ${followUp(context, "daemon status")} to see it.`,
    );
    return 1;
  }
  if (json) writeResult(write, { status: "running" });
  else write(restarted.status === undefined ? "Daemon running\n" : runningLines(restarted.status));
  return 0;
}

// fallow-ignore-next-line complexity -- daemon subcommand parsing is a single CLI boundary.
async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token } = context;
  const { command, flagArgs } = subcommand(argv, context.path);
  const values = commandArgs(flagArgs, {
    "at-boot": { type: "boolean" },
    "at-login": { type: "boolean" },
    follow: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
  });
  if (command === undefined || isHelp(command) || values.help) {
    environment.stdout.write(
      "Usage: simlock daemon <start|stop|restart|status|logs [--follow]|install [--at-boot|--at-login]|uninstall>\n",
    );
    return 0;
  }
  if (values.positionals.length > 0) throw new UsageError("daemon accepts exactly one subcommand");
  if (values.follow && command !== "logs") throw new UsageError("--follow applies only to logs");
  if ((values["at-boot"] || values["at-login"]) && command !== "install") {
    throw new UsageError(`--at-${values["at-boot"] ? "boot" : "login"} applies only to install`);
  }
  const onRestart = values.json
    ? undefined
    : (): void => {
        environment.stdout.write("A restart is running; waiting for it to end.\n");
      };
  if (command === "start") {
    const status = await startDaemon(context);
    if (values.json) writeResult((value) => environment.stdout.write(value), { status: "running" });
    else environment.stdout.write(runningLines(status));
    return 0;
  }
  if (command === "install") {
    const access = serviceAccess(environment, "daemon install");
    const { manager, definition, user: lookupUser, checkConfig } = access;
    const service = await definition();
    const wanted = await wantsAtBoot(access, service, {
      atBoot: values["at-boot"] === true,
      atLogin: values["at-login"] === true,
    });
    await checkConfig();
    const options = wanted
      ? { atBoot: await atBootAccount(access, service, "daemon install --at-boot") }
      : {};
    await manager.prepare(service, "install", options);
    const { installed, status, stopped } = await installService(context, {
      manager,
      definition: service,
      options,
      onRestart,
    });
    if (values.json) {
      writeResult((value) => environment.stdout.write(value), {
        status: "installed",
        ...(stopped ? { stopped: true } : {}),
        service: {
          state: "installed",
          manager: manager.manager,
          name: installed.name,
          path: installed.path,
          ...(wanted ? { atBoot: true } : {}),
        },
      });
    } else {
      if (stopped) environment.stdout.write("Stopped the running daemon; leases are kept.\n");
      const kind = wanted ? " at boot" : "";
      environment.stdout.write(
        `Service installed: ${installed.name} (${manager.manager}${kind})\n`,
      );
      environment.stdout.write(runningLines(status));
      environment.stdout.write(
        wanted
          ? "It starts after a reboot, before anyone logs in.\n"
          : manager.manager === "systemd"
            ? `To start after a reboot without logging in, run: loginctl enable-linger ${userForHint(lookupUser)}\n`
            : "To start after a reboot, turn on automatic login for this user.\n",
      );
    }
    return 0;
  }
  if (command === "uninstall") {
    const { manager, definition } = serviceAccess(environment, "daemon uninstall");
    const service = await definition();
    const state = await manager.state(service);
    const name = nameOf(state, service);
    const writeJson = (status: string, extra: Record<string, unknown>): void =>
      writeResult((value) => environment.stdout.write(value), {
        status,
        ...extra,
        service: {
          state: "not-installed",
          manager: manager.manager,
          name,
        },
      });
    if (state.state === "not-installed") {
      if (values.json) writeJson("not-installed", {});
      else environment.stdout.write(`Service not installed: ${service.name}\n`);
      return 0;
    }
    await refuseWhileUpdating(context);
    await manager.prepare(service, "uninstall");
    const { stopped } = await uninstallService(context, {
      manager,
      definition: service,
      // why: an update that waited for its leases may have begun while the user typed the sudo password, and one may have been asked for while a restart ended.
      check: () => refuseWhileUpdating(context),
      onRestart,
    });
    if (values.json) writeJson("removed", stopped ? { stopped: true } : {});
    else {
      if (stopped) environment.stdout.write("Daemon stopping\n");
      environment.stdout.write(`Service removed: ${name} (${manager.manager})\n`);
    }
    return 0;
  }
  if (command === "stop") {
    let update: RunningUpdate = null;
    const stopped = await stopRunningDaemon(environment, token, {
      onRestart,
      onUpdate: values.json
        ? undefined
        : (running) => {
            update = running;
          },
    });
    const status = stopped ? "stopping" : "not-running";
    if (values.json) writeResult((value) => environment.stdout.write(value), { status });
    else {
      environment.stdout.write(stopped ? "Daemon stopping\n" : `${notRunning(environment)}\n`);
      environment.stdout.write(await updateNotice(environment, update));
    }
    return 0;
  }
  if (command === "restart") return restartDaemon(context, values.json === true, onRestart);
  if (command === "status") return daemonStatus(context, values.json === true);
  if (command === "logs" && values.follow) {
    if (values.json) throw new UsageError("--follow cannot be combined with --json");
    if (environment.followLogFile === undefined) {
      throw new Error("Daemon log reader is unavailable");
    }
    await environment.followLogFile();
    return 0;
  }
  if (command === "logs") {
    if (environment.readLogFile === undefined) throw new Error("Daemon log reader is unavailable");
    const lines = (await environment.readLogFile()).trimEnd().split("\n");
    const output = escapeControlLines(lines.slice(-100).join("\n"));
    if (values.json) writeResult((value) => environment.stdout.write(value), { logs: output });
    else if (output !== "") environment.stdout.write(`${output}\n`);
    return 0;
  }
  throw new UsageError(`Unknown daemon command: ${String(command)}`);
}

export { run };
