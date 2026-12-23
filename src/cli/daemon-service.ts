import { connectDaemonClient } from "./connect.js";
import type { CliEnvironment } from "./types.js";

const STOP_LIMIT_MS = 300_000;
const STOP_POLL_MS = 100;
const UPDATER_LIMIT_MS = 20_000;

/** why: install and uninstall change the service under a daemon that would otherwise keep the old
 * one's files open; a clean stop keeps the leases, and the wait is bounded (architecture rule 11).
 * A stopping daemon refuses new connections while it still holds its socket, so the wait ends when
 * the socket is released, not when a connection is refused. */
export async function stopRunningDaemon(
  environment: CliEnvironment,
  token: string | undefined,
): Promise<boolean> {
  const { clock } = environment;
  const deadline = clock.now() + UPDATER_LIMIT_MS;
  let stopped = false;
  for (;;) {
    // why: asked before the stop, so a pass that finds no updater is the last one: nothing is left to start a daemon after it. An updater past its last check still starts one, which the next pass stops. One busy with an install outlasts the limit and heeds the request later.
    const updaterRunning = (await environment.askUpdatersToStop()) && clock.now() < deadline;
    try {
      if (await stopAnsweringDaemon(environment, token)) stopped = true;
    } catch (error: unknown) {
      // why: the daemon going down for the restart may close this connection or refuse its credential.
      if (!updaterRunning) throw error;
    }
    if (!updaterRunning) return stopped;
    await environment.sleep(STOP_POLL_MS);
  }
}

async function stopAnsweringDaemon(
  environment: CliEnvironment,
  token: string | undefined,
): Promise<boolean> {
  let client;
  try {
    client = await connectDaemonClient(environment, token, { launch: false });
  } catch (error: unknown) {
    if (await environment.isDaemonAbsent(error)) return false;
    throw error;
  }
  try {
    await client.stopDaemon();
  } finally {
    await client.close();
  }
  await waitForDaemonGone(environment);
  return true;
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
