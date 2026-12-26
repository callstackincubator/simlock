// why: `--since` without `--follow` never launches a daemon -- with none running the event history
// is read here instead, through the history reader, loaded only for that path.
import { EVENTS_PAGE_MAX } from "../../contract/events-page/index.js";
import { isSimlockError, SimlockError } from "../../contract/errors/index.js";
import { parseDuration } from "../duration.js";
import { connectDaemonClient } from "../connect.js";
import { commandArgs, writeResult } from "../args.js";
import { waitForTermination } from "../termination.js";
import type { EventPush, EventsReplayOutput, SimlockAdminClient } from "../../admin/index.js";
import type { CommandContext } from "../tree.js";

type EventEnvelope = EventsReplayOutput[number];

async function run(
  argv: readonly string[],
  { environment, token }: CommandContext,
): Promise<number> {
  const values = commandArgs(argv, {
    follow: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    since: { type: "string" },
  });
  if (values.help) {
    environment.stdout.write("Usage: simlock events [--follow] [--since <duration>]\n");
    return 0;
  }
  const sinceTs =
    typeof values.since === "string"
      ? environment.clock.now() - parseDuration(values.since)
      : undefined;
  const follow = values.follow === true;
  const client = await connectForEvents(environment, token, follow ? undefined : sinceTs);
  if (client === undefined) return 0;
  try {
    if (follow) {
      await followEvents(client, sinceTs, environment);
    } else {
      for (const lines of await replayLines(client, sinceTs)) environment.stdout.write(lines);
    }
    return 0;
  } finally {
    await client.close();
  }
}

async function connectForEvents(
  environment: CommandContext["environment"],
  token: string | undefined,
  historySinceTs: number | undefined,
): Promise<SimlockAdminClient | undefined> {
  // why: a farm keeps its own history, so in remote mode `--since` replays from it and never reads this machine's `history.db`.
  if (historySinceTs === undefined || environment.remote !== undefined) {
    return connectDaemonClient(environment, token);
  }
  try {
    return await connectDaemonClient(environment, token, { launch: false });
  } catch (error: unknown) {
    if (!(await environment.isDaemonAbsent(error))) throw error;
    for (const event of await environment.readEventHistory(historySinceTs))
      writeResult((value) => environment.stdout.write(value), event);
    return undefined;
  }
}

// why: the daemon refuses a range too large for one answer, and a page only goes back in time, so those pages are held here, as text to stay small, and answered oldest first.
async function replayLines(
  client: SimlockAdminClient,
  sinceTs: number | undefined,
  onPrinted: (event: EventEnvelope) => void = () => undefined,
): Promise<readonly string[]> {
  const text = (events: readonly EventEnvelope[]): string => {
    let lines = "";
    for (const event of events) {
      onPrinted(event);
      lines += `${JSON.stringify(event)}\n`;
    }
    return lines;
  };
  if (sinceTs === undefined) return [text(await client.replayEvents({}))];
  try {
    return [text(await client.replayEvents({ sinceTs }))];
  } catch (error: unknown) {
    if (!isSimlockError(error) || error.code !== "HISTORY_RANGE_TOO_LARGE") throw error;
  }
  const pages: string[] = [];
  let beforeId: string | undefined;
  for (;;) {
    const page = await olderPage(client, beforeId);
    const inRange = page.filter((event) => event.timestamp > sinceTs);
    pages.push(text(inRange));
    const oldest = page[0];
    if (oldest === undefined || inRange.length < page.length) return pages.reverse();
    beforeId = oldest.id;
  }
}

async function olderPage(
  client: SimlockAdminClient,
  beforeId: string | undefined,
): Promise<readonly EventEnvelope[]> {
  try {
    return await client.replayEvents({
      limit: EVENTS_PAGE_MAX,
      ...(beforeId === undefined ? {} : { beforeId }),
    });
  } catch (error: unknown) {
    // why: the history drops its oldest events first, so when it no longer has the one just read it has nothing older either.
    if (beforeId !== undefined && isSimlockError(error) && error.code === "HISTORY_NOT_KEPT") {
      return [];
    }
    throw error;
  }
}

async function followEvents(
  client: SimlockAdminClient,
  sinceTs: number | undefined,
  environment: CommandContext["environment"],
): Promise<void> {
  const { eventKey } = await import("../../bus/index.js");
  // why: the daemon closes a connection that does not read its events, and one that stops closes them all; without this the command would wait for events that cannot come.
  const lost = new Promise<void>((resolve) => {
    client.onConnectionLost(() => resolve());
  });
  let buffered: EventPush[] | undefined = [];
  const unsubscribe = await client.subscribeEvents((event) => {
    if (buffered === undefined) writeResult((value) => environment.stdout.write(value), event);
    else buffered.push(event);
  });
  const printed = new Set<string>();
  const replayed = await replayLines(client, sinceTs, (event) => printed.add(eventKey(event)));
  for (const lines of replayed) environment.stdout.write(lines);
  const pending = buffered;
  buffered = undefined;
  for (const push of pending) {
    if (!printed.has(eventKey(push.event)))
      writeResult((value) => environment.stdout.write(value), push);
  }
  const termination = waitForTermination(environment.signals);
  const ended = await Promise.race([
    termination.settled.then(() => "asked" as const),
    lost.then(() => "lost" as const),
  ]);
  if (ended === "lost") {
    termination.dispose();
    throw new SimlockError(
      "DAEMON_CONNECTION_LOST",
      "transport",
      "The connection to the daemon ended, so later events are not shown. Read the ones you missed with `simlock events --since <duration>`.",
      {},
    );
  }
  await unsubscribe();
}

export { run };
