import { connectDaemonClient } from "./connect.js";
import type { CliEnvironment } from "./types.js";

const STOP_LIMIT_MS = 300_000;
const STOP_POLL_MS = 100;
const UPDATE_ANSWER_LIMIT_MS = 1_000;
const RESTART_POLL_MS = 100;
/** why: a daemon mostly frees its socket in the moment after it has closed its connections, so only one held longer is worth asking who holds it. */
const FREED_LIMIT_MS = 1_000;
/** why: one stop, and one for each daemon that a restart or another command started beside it; more than a few means something keeps starting them. */
const STOP_ROUNDS = 5;
/** why: past the restart helper's own limits, so this ends only a wait for one that is stuck. */
const RESTART_END_LIMIT_MS = 15 * 60_000;

type Client = Awaited<ReturnType<typeof connectDaemonClient>>;
export type RunningUpdate = Awaited<ReturnType<Client["updateDaemon"]>>["update"];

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
  }: {
    readonly onUpdate?: ((update: RunningUpdate) => void) | undefined;
    readonly onRestart?: (() => void) | undefined;
  } = {},
): Promise<boolean> {
  let stopped = false;
  for (let round = 0; round < STOP_ROUNDS; round += 1) {
    await waitForRestartEnd(environment, onRestart);
    const outcome = await stopOnce(environment, token, onUpdate);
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
    return await waitForDaemonGone(environment, token, () => endedAt);
  } finally {
    await client.close();
  }
}

/** why: a restart's helper starts a daemon after the stop it asked for, so a stop beside it would be undone. */
export async function waitForRestartEnd(
  environment: CliEnvironment,
  onRestart: (() => void) | undefined,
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

/** why: what a running daemon says of its update; one that is absent, refuses or does not answer in time says nothing. */
export function readRunningUpdate(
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
): Promise<"gone" | "replaced"> {
  const deadline = environment.clock.now() + STOP_LIMIT_MS;
  while (await environment.daemonEndpointPresent()) {
    const now = environment.clock.now();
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
