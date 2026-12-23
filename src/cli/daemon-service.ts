import { connectDaemonClient } from "./connect.js";
import { UsageError } from "./errors.js";
import type { StatusGetOutput } from "../admin/index.js";
import type {
  AtBootAccount,
  InstalledService,
  ServiceDefinition,
  ServiceInstallOptions,
  ServiceManager,
} from "../ports/service/index.js";
import { InterruptedError } from "./interrupted.js";
import { errorMessage, withoutFinalStop } from "../shared/error-message/index.js";
import type { CommandContext } from "./tree.js";
import type { CliEnvironment, CliServiceAccess } from "./types.js";

const STOP_LIMIT_MS = 300_000;
const STOP_POLL_MS = 100;
const UPDATE_ANSWER_LIMIT_MS = 1_000;
const RESTART_POLL_MS = 100;
const QUIET_STOP_MS = 2_000;
/** why: SIGHUP is a connection or a window that closed. */
export const HELD_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
/** why: a daemon mostly frees its socket in the moment after it has closed its connections, so only one held longer is worth asking who holds it. */
const FREED_LIMIT_MS = 1_000;
/** why: one stop, and one for each daemon that a restart or another command started beside it; more than a few means something keeps starting them. */
const STOP_ROUNDS = 5;
/** why: past the restart helper's own limits, so this ends only a wait for one that is stuck. */
const RESTART_END_LIMIT_MS = 15 * 60_000;

type Client = Awaited<ReturnType<typeof connectDaemonClient>>;
export type RunningUpdate = Awaited<ReturnType<Client["updateDaemon"]>>["update"];

export interface ServiceAccess extends Pick<
  CliServiceAccess,
  "checkConfig" | "definition" | "home" | "user" | "windowSettings"
> {
  readonly manager: ServiceManager;
}

export function serviceAccess(
  environment: CommandContext["environment"],
  command: string,
): ServiceAccess {
  const { service } = environment;
  if (service?.manager === undefined) {
    throw new UsageError(`${command} is supported on macOS, Linux and Windows only`);
  }
  return {
    manager: service.manager,
    definition: service.definition,
    user: service.user,
    checkConfig: service.checkConfig,
    home: service.home,
    windowSettings: service.windowSettings,
  };
}

/** why: ADR 0134 §1, §2 and §6: the refusals of a service that starts at boot, all before anything changes. */
export async function atBootAccount(
  access: ServiceAccess,
  service: ServiceDefinition,
  command: string,
): Promise<AtBootAccount> {
  const flag = command.split(" ").at(-1) ?? command;
  if (access.manager.manager !== "launchd") {
    throw new UsageError(`${flag} is supported on macOS only`);
  }
  if (service.role !== "worker") throw new UsageError(`${flag} installs a worker's service only`);
  const user = access.user();
  if (user === "root") {
    throw new UsageError(
      `Run simlock ${command} as the worker's user, not as root; it asks for sudo where it needs it`,
    );
  }
  const windows = await access.windowSettings();
  if (windows.length > 0) {
    throw new UsageError(
      `${flag} needs ${windows.join(" and ")} true: with nobody logged in there is no screen to show devices on`,
    );
  }
  return { user, home: access.home };
}

/** why: a container run with a uid that has no passwd entry makes the lookup throw; the hint is
 * advice, so install names a placeholder instead of failing after the service is already in place. */
export function userForHint(lookupUser: () => string): string {
  try {
    return lookupUser();
  } catch {
    return "<user>";
  }
}

export async function startDaemon(context: CommandContext): Promise<StatusGetOutput> {
  const { environment, token } = context;
  const client = await connectDaemonClient(environment, token, {
    launch: true,
    untilStarted: true,
  });
  try {
    return await client.getStatus();
  } finally {
    await client.close();
  }
}

/** why: install and uninstall change the service under a daemon that would otherwise keep the old
 * one's files open; a clean stop keeps the leases, and the wait is bounded (architecture rule 11).
 * A stopping daemon refuses new connections while it still holds its socket, so the wait ends when
 * the socket is released, not when a connection is refused. */
export async function stopRunningDaemon(
  environment: CliEnvironment,
  token: string | undefined,
  {
    onUpdate,
    onRestart,
    onWait,
  }: {
    readonly onUpdate?: ((update: RunningUpdate) => void) | undefined;
    readonly onRestart?: (() => void) | undefined;
    readonly onWait?: ((notice: string) => void) | undefined;
  } = {},
): Promise<boolean> {
  let stopped = false;
  for (let round = 0; round < STOP_ROUNDS; round += 1) {
    await waitForRestartEnd(environment, onRestart);
    const outcome = await stopOnce(environment, token, onUpdate, onWait);
    stopped ||= outcome !== "absent";
    // why: a restart asked for just before this stop names itself only once its helper runs, and starts a daemon if its own stop was accepted beside this one.
    if (outcome !== "replaced" && !(await restartRuns(environment))) return stopped;
  }
  return notStopped("Another daemon started each time the running one was stopped.");
}

async function notStopped(message: string): Promise<never> {
  const { SimlockError } = await import("../contract/errors/index.js");
  throw new SimlockError("SERVICE_FAILED", "domain", message, {});
}

async function stopOnce(
  environment: CliEnvironment,
  token: string | undefined,
  onUpdate: ((update: RunningUpdate) => void) | undefined,
  onWait: ((notice: string) => void) | undefined,
): Promise<"absent" | "gone" | "replaced"> {
  let client;
  try {
    client = await connectDaemonClient(environment, token, { launch: false });
  } catch (error: unknown) {
    if (await environment.isDaemonAbsent(error)) return "absent";
    throw error;
  }
  let endedAt: number | undefined;
  client.onConnectionLost(() => {
    endedAt ??= environment.clock.now();
  });
  try {
    // why: asked beside the stop and not before it, so a daemon that answers late or not at all never holds the stop up.
    const asked = onUpdate === undefined ? undefined : readUpdate(client);
    await client.stopDaemon();
    if (asked !== undefined) onUpdate?.(await answeredSoon(environment, asked));
    // why: a stopping daemon keeps its connections to its end, so this one says when that daemon, and not another, is gone.
    return await waitForDaemonGone(environment, token, () => endedAt, onWait);
  } finally {
    await client.close();
  }
}

/** why: a restart's helper starts a daemon after the stop it asked for, so a stop beside it would be undone. */
export async function waitForRestartEnd(
  environment: CliEnvironment,
  onRestart?: () => void,
): Promise<void> {
  const { clock, sleep } = environment;
  const deadline = clock.now() + RESTART_END_LIMIT_MS;
  let told = false;
  while ((await restartRuns(environment)) && clock.now() < deadline) {
    if (!told) onRestart?.();
    told = true;
    await sleep(RESTART_POLL_MS);
  }
}

async function restartRuns({ service }: CliEnvironment): Promise<boolean> {
  return (await service?.restart?.())?.live === true;
}

export function noticeTo({ stderr }: CliEnvironment): (notice: string) => void {
  return (notice) => stderr.write(`${JSON.stringify({ notice })}\n`);
}

/** why: a service that is half changed is worse than a late stop, so a signal waits for the change or its undoing to end. A service that could not be put back is the more important answer. */
export async function holdingSignals<T>(
  environment: CliEnvironment,
  work: () => Promise<T>,
): Promise<T> {
  const { signals, stderr, stdout } = environment;
  let stopped = false;
  const stop = (): void => {
    noticeTo(environment)(
      stopped
        ? "Still finishing the change under way; it stops after that."
        : "Stopping when the change under way has ended.",
    );
    stopped = true;
  };
  // why: after a SIGHUP the terminal is gone, and no line that cannot be written may end the change. They stay, because the result is written after it.
  for (const output of [stdout, stderr]) output.on?.("error", () => undefined);
  for (const signal of HELD_SIGNALS) signals.on(signal, stop);
  try {
    const value = await work();
    if (stopped) throw new InterruptedError({ changed: true });
    return value;
  } catch (cause: unknown) {
    const { ServiceLostError } = await import("../ports/service/index.js");
    if (!stopped || cause instanceof InterruptedError || cause instanceof ServiceLostError) {
      throw cause;
    }
    throw new InterruptedError({ cause });
  } finally {
    for (const signal of HELD_SIGNALS) signals.off(signal, stop);
  }
}

export interface ServiceChange {
  readonly manager: ServiceManager;
  readonly definition: ServiceDefinition;
  readonly options?: ServiceInstallOptions;
  /** why: the last refusal, asked when the service is known and nothing is written yet. */
  readonly check?: () => Promise<void>;
  readonly onRestart?: (() => void) | undefined;
  /** why: the running daemon was stopped for the change, which a change that fails afterwards does not say. */
  readonly onStopped?: (() => void) | undefined;
  /** why: what must work without the service before its removal counts, so a failure of it, or a signal, does not leave neither. */
  readonly after?: (() => Promise<void>) | undefined;
}

interface Changed {
  readonly stopped: boolean;
}

/** why: every change of a service runs here, so `daemon install`, `daemon uninstall` and `setup` undo a failed one alike: nothing is written before `check`, and the worker's start is part of the change. */
async function changingService<T>(
  context: CommandContext,
  { check, definition, manager, onRestart, onStopped, options }: ServiceChange,
  change: (options: ServiceInstallOptions) => Promise<T>,
): Promise<T & Changed> {
  const { environment, token } = context;
  const { restoring } = await import("../ports/service/index.js");
  // why: the last check must see the daemon the restart brings, and Ctrl-C may still end this wait at once.
  await waitForRestartEnd(environment, onRestart);
  const onWait = noticeTo(environment);
  const told = { ...options, onWait };
  let stopped = false;
  return holdingSignals(environment, async () => {
    try {
      const steps = async () => {
        await manager.stage(definition, told);
        stopped = await stopRunningDaemon(environment, token, { onRestart, onWait });
        if (stopped) onStopped?.();
        return { ...(await change(told)), stopped };
      };
      return await restoring(manager, definition, told, steps, check);
    } catch (error: unknown) {
      if (stopped) await startAgain(context, error);
      throw error;
    }
  });
}

/** why: a daemon this command stopped runs again, whatever failed, and one that does not start is part of what happened. */
async function startAgain(context: CommandContext, change: unknown): Promise<void> {
  const quiet = { ...context.environment, stderr: { write: () => undefined } };
  try {
    await startDaemon({ ...context, environment: quiet });
  } catch (error: unknown) {
    const { ServiceFailedError, ServiceLostError } = await import("../ports/service/index.js");
    if (change instanceof ServiceLostError) return;
    throw new ServiceFailedError(
      `${withoutFinalStop(errorMessage(change))}. The service is as it was, but its daemon did not start again: ${errorMessage(error)}`,
      { cause: change },
    );
  }
}

export function installService(
  context: CommandContext,
  change: ServiceChange,
): Promise<Changed & { readonly installed: InstalledService; readonly status: StatusGetOutput }> {
  const { definition, manager } = change;
  return changingService(context, change, async (options) => {
    const installed = await manager.install(definition, options);
    try {
      return { installed, status: await startDaemon(context) };
    } catch (error: unknown) {
      // why: on Windows a daemon outlives its task (ADR 0086 §4), so only its own stop ends one that is slow to start; one that answers nothing cannot be ended here.
      if (manager.manager === "task-scheduler") {
        await stopRunningDaemon(context.environment, context.token).catch(() => undefined);
      }
      throw error;
    }
  });
}

export function uninstallService(context: CommandContext, change: ServiceChange): Promise<Changed> {
  const { after, definition, manager } = change;
  return changingService(context, change, async (options) => {
    await manager.uninstall(definition, options);
    await after?.();
    return {};
  });
}

/** why: what a running daemon says of its update; one that is absent, refuses or does not answer in time says nothing. */
async function readRunningUpdate(
  environment: CliEnvironment,
  token: string | undefined,
): Promise<RunningUpdate> {
  return askDaemon(environment, token, readUpdate, () => null);
}

/** why: a look at the daemon on a connection of its own, which never launches one; `null` when it does not answer in time. */
export async function askDaemon<T>(
  environment: CliEnvironment,
  token: string | undefined,
  ask: (client: Client) => Promise<T>,
  onError: (error: unknown) => T | Promise<T>,
  limitMs = UPDATE_ANSWER_LIMIT_MS,
): Promise<T | null> {
  const aborted = new AbortController();
  // why: the command's own connection says what it falls back to; this one only looks.
  const quiet = { ...environment, stderr: { write: () => undefined } };
  let client: Client | undefined;
  const asked = (async () => {
    try {
      const connected = await connectDaemonClient(quiet, token, {
        launch: false,
        signal: aborted.signal,
      });
      if (aborted.signal.aborted) {
        void connected.close().catch(() => undefined);
        return null;
      }
      client = connected;
      return await ask(connected);
    } catch (error: unknown) {
      return onError(error);
    }
  })();
  const answer = await answeredSoon(environment, asked, limitMs);
  aborted.abort();
  void client?.close().catch(() => undefined);
  return answer;
}

async function readUpdate(client: Client): Promise<RunningUpdate> {
  try {
    return (await client.updateDaemon({ query: true })).update;
  } catch {
    return null;
  }
}

export async function answeredSoon<T>(
  { clock }: CliEnvironment,
  asked: Promise<T>,
  limitMs = UPDATE_ANSWER_LIMIT_MS,
): Promise<T | null> {
  let timer: ReturnType<typeof clock.setTimer> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = clock.setTimer(limitMs, () => resolve(null));
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    if (timer !== undefined) clock.cancel(timer);
  }
}

/** why: a stopping daemon holds its socket until it has drained, so a stop is done only when the
 * socket is gone; a new daemon started earlier would meet the closing one. A daemon that lost a race
 * to start may take the socket the moment it is free, and was never asked to stop: `replaced`. */
async function waitForDaemonGone(
  environment: CliEnvironment,
  token: string | undefined,
  endedAt: () => number | undefined,
  onWait: ((notice: string) => void) | undefined,
): Promise<"gone" | "replaced"> {
  const deadline = environment.clock.now() + STOP_LIMIT_MS;
  let told = false;
  while (await environment.daemonEndpointPresent()) {
    const now = environment.clock.now();
    if (!told && now >= deadline - STOP_LIMIT_MS + QUIET_STOP_MS) {
      told = true;
      onWait?.("Waiting for the running daemon to stop, for at most 300 s.");
    }
    const freedLate = now - (endedAt() ?? now) >= FREED_LIMIT_MS;
    if (freedLate && !(await isClosing(environment, token))) return "replaced";
    if (now >= deadline) return notStopped("The running daemon did not stop within 300 s.");
    await environment.sleep(STOP_POLL_MS);
  }
  return "gone";
}

/** why: a daemon closes its connections one after another and waits for each silent peer, and until it has freed its socket it drops a new connection at once; any other answer, a refusal too, is the next stop's to deal with. */
async function isClosing(environment: CliEnvironment, token: string | undefined): Promise<boolean> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  const closing = await askDaemon(
    environment,
    token,
    async () => false,
    (error) => isSimlockError(error) && error.code === "DAEMON_CONNECTION_LOST",
  );
  return closing ?? true;
}

export function outlivesDaemon(update: RunningUpdate): update is NonNullable<RunningUpdate> {
  return update !== null && update.stage !== "waiting";
}

/** why: the updater outlives the daemon and starts one when it ends, which would undo the uninstall. The daemon is asked first: its updater is not to be found in the moment after it was started. */
export async function refuseWhileUpdating({ environment, token }: CommandContext): Promise<void> {
  const told = await readRunningUpdate(environment, token);
  const update = outlivesDaemon(told) ? told : await environment.service?.updater?.();
  if (update === undefined) return;
  const { SimlockError } = await import("../contract/errors/index.js");
  throw new SimlockError(
    "DAEMON_UPDATING",
    "domain",
    `An update to ${update.to} is running and starts the daemon again. The service was not removed. Run this again when the update has ended.`,
    {},
  );
}
