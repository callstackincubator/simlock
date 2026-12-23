import { connectDaemonClient } from "./connect.js";
import type { CliEnvironment } from "./types.js";

const STOP_LIMIT_MS = 300_000;
const STOP_POLL_MS = 100;
const UPDATE_ANSWER_LIMIT_MS = 1_000;

type Client = Awaited<ReturnType<typeof connectDaemonClient>>;
export type RunningUpdate = Awaited<ReturnType<Client["updateDaemon"]>>["update"];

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
