import { connectDaemonClient } from "./connect.js";
import { isSimlockError, SimlockError } from "../contract/errors/index.js";
import type { CommandContext } from "./tree.js";

const DAEMON_LIMIT_MS = 30_000;

/** why: ADR 0099 §1 and §6: a command that changes the running daemon asks it and nobody else. The connect and the call together end `DAEMON_LIMIT_MS` after the connect began (architecture rule 11), at which point the socket's close is started and not awaited, since a silent daemon may never finish it. A daemon that drops the connection ends the same way. None running (no endpoint) answers `undefined`; any other failure is the command's. */
export async function callRunningDaemon<T>(
  { environment, token }: CommandContext,
  lostMessage: string,
  call: (client: Awaited<ReturnType<typeof connectDaemonClient>>) => Promise<T>,
): Promise<T | undefined> {
  const aborted = new AbortController();
  const lost = () => new SimlockError("DAEMON_CONNECTION_LOST", "transport", lostMessage, {});
  let client: Awaited<ReturnType<typeof connectDaemonClient>> | undefined;
  let timer: ReturnType<typeof environment.clock.setTimer> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = environment.clock.setTimer(DAEMON_LIMIT_MS, () => {
      aborted.abort();
      void client?.close().catch(() => undefined);
      reject(lost());
    });
  });
  const work = async () => {
    try {
      client = await connectDaemonClient(environment, token, {
        launch: false,
        signal: aborted.signal,
      });
    } catch (error: unknown) {
      if (await environment.isDaemonAbsent(error)) return undefined;
      throw error;
    }
    return call(client);
  };
  try {
    return await Promise.race([work(), limit]);
  } catch (error: unknown) {
    if (isSimlockError(error) && error.code === "DAEMON_CONNECTION_LOST") throw lost();
    throw error;
  } finally {
    if (timer !== undefined) environment.clock.cancel(timer);
    // why: at the limit the close already started and a silent daemon may never finish it, so only a normal end waits for it.
    if (!aborted.signal.aborted) await client?.close().catch(() => undefined);
  }
}
