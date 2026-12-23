import { connectDaemonClient } from "./connect.js";
import { UsageError } from "./errors.js";
import type { StatusGetOutput } from "../admin/index.js";
import type { AtBootAccount, ServiceDefinition, ServiceManager } from "../ports/service/index.js";
import type { CommandContext } from "./tree.js";
import type { CliEnvironment, CliServiceAccess } from "./types.js";

const STOP_LIMIT_MS = 300_000;
const STOP_POLL_MS = 100;
const UPDATE_ANSWER_LIMIT_MS = 1_000;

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
  onUpdate?: (update: RunningUpdate) => void,
): Promise<boolean> {
  let client;
  try {
    client = await connectDaemonClient(environment, token, { launch: false });
  } catch (error: unknown) {
    if (await environment.isDaemonAbsent(error)) return false;
    throw error;
  }
  try {
    // why: asked beside the stop and not before it, so a daemon that answers late or not at all never holds the stop up.
    const asked = onUpdate === undefined ? undefined : readUpdate(client);
    await client.stopDaemon();
    if (asked !== undefined) onUpdate?.(await answeredSoon(environment, asked));
  } finally {
    await client.close();
  }
  await waitForDaemonGone(environment);
  return true;
}

/** why: what a running daemon says of its update; one that is absent, refuses or does not answer in time says nothing. */
async function readRunningUpdate(
  environment: CliEnvironment,
  token: string | undefined,
): Promise<RunningUpdate> {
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
      return await readUpdate(connected);
    } catch {
      return null;
    }
  })();
  const update = await answeredSoon(environment, asked);
  aborted.abort();
  void client?.close().catch(() => undefined);
  return update;
}

async function readUpdate(client: Client): Promise<RunningUpdate> {
  try {
    return (await client.updateDaemon({ query: true })).update;
  } catch {
    return null;
  }
}

async function answeredSoon(
  { clock }: CliEnvironment,
  asked: Promise<RunningUpdate>,
): Promise<RunningUpdate> {
  let timer: ReturnType<typeof clock.setTimer> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = clock.setTimer(UPDATE_ANSWER_LIMIT_MS, () => resolve(null));
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    if (timer !== undefined) clock.cancel(timer);
  }
}

/** why: a stopping daemon holds its socket until it has drained, so a stop is done only when the
 * socket is gone; a new daemon started earlier would meet the closing one. */
async function waitForDaemonGone(environment: CliEnvironment): Promise<void> {
  const deadline = environment.clock.now() + STOP_LIMIT_MS;
  while (await environment.daemonEndpointPresent()) {
    if (environment.clock.now() >= deadline) {
      const { SimlockError } = await import("../contract/errors/index.js");
      throw new SimlockError(
        "SERVICE_FAILED",
        "domain",
        "The running daemon did not stop within 300 s.",
        {},
      );
    }
    await environment.sleep(STOP_POLL_MS);
  }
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
