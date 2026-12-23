import { connectDaemonClient } from "./connect.js";
import { isSimlockError, SimlockError } from "../contract/errors/index.js";
import type { CommandContext } from "./tree.js";

const DAEMON_LIMIT_MS = 30_000;

/** why: ADR 0099 §1 and §6: a command that changes the running daemon asks it and nobody else. The connect and the call together end `DAEMON_LIMIT_MS` after the connect began (architecture rule 11), at which point the socket's close is started and not awaited, since a silent daemon may never finish it. The limit firing says "did not answer in 30 s"; a daemon that drops the connection says it closed it, with the command's "may still happen" sentence only once the call was sent, and a drop before that is the client's own error. None running (no endpoint) answers `undefined`; any other failure is the command's. With `keepOpen` the caller of a call that succeeded closes the connection it was given. */
export async function callRunningDaemon<T>(
  { environment, token }: CommandContext,
  messages: { readonly timeout: string; readonly closed: string },
  call: (client: Awaited<ReturnType<typeof connectDaemonClient>>) => Promise<T>,
  { keepOpen = false }: { readonly keepOpen?: boolean } = {},
): Promise<T | undefined> {
  const aborted = new AbortController();
  const lost = (message: string) =>
    new SimlockError("DAEMON_CONNECTION_LOST", "transport", message, {});
  let sent = false;
  let kept = false;
  let client: Awaited<ReturnType<typeof connectDaemonClient>> | undefined;
  let timer: ReturnType<typeof environment.clock.setTimer> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = environment.clock.setTimer(DAEMON_LIMIT_MS, () => {
      aborted.abort();
      void client?.close().catch(() => undefined);
      reject(lost(messages.timeout));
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
    sent = true;
    return call(client);
  };
  try {
    const answer = await Promise.race([work(), limit]);
    kept = keepOpen;
    return answer;
  } catch (error: unknown) {
    if (aborted.signal.aborted) throw lost(messages.timeout);
    if (sent && isSimlockError(error) && error.code === "DAEMON_CONNECTION_LOST") {
      throw lost(messages.closed);
    }
    throw error;
  } finally {
    if (timer !== undefined) environment.clock.cancel(timer);
    // why: at the limit the close already started and a silent daemon may never finish it, so only a normal end waits for it.
    if (!aborted.signal.aborted && !kept) await client?.close().catch(() => undefined);
  }
}
