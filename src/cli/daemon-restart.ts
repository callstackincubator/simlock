import type { SimlockAdminClient, StatusGetOutput } from "../admin/index.js";
import { isSimlockError, SimlockError } from "../contract/errors/index.js";
import { withStop } from "../shared/error-message/index.js";
import { answeredSoon, askDaemon } from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import { waitForTermination } from "./termination.js";
import type { CommandContext } from "./tree.js";
import type { RestartRecord } from "../updater/index.js";

const POLL_MS = 100;
const QUIET_MS = 5_000;
const ASK_LIMIT_MS = 10_000;
/** why: past the helper's own limits: 10 minutes for the old daemon to stop, 30 s after it is killed, then 2 to start one and 2 for it to run. */
const RESTART_LIMIT_MS = 15 * 60_000;
/** why: a helper of another release leaves no record, so what the daemons show alone bounds the wait: it asks for the stop as soon as it runs, and has 4 minutes to start a daemon. */
const NO_RECORD_LIMIT_MS = { answers: 30_000, stopping: RESTART_LIMIT_MS, gone: 5 * 60_000 };

type OldDaemon = keyof typeof NO_RECORD_LIMIT_MS;
type NewDaemon =
  | { readonly state: "running"; readonly status?: StatusGetOutput }
  | { readonly state: "starting" | "gone" | "unknown" };

export type Restarted =
  | { readonly interrupted: true }
  | { readonly interrupted: false; readonly status: StatusGetOutput | undefined };

export function readRestartRecord({
  environment,
}: Pick<CommandContext, "environment">): Promise<RestartRecord | undefined> {
  return environment.service?.restart?.() ?? Promise.resolve(undefined);
}

function failed(message: string): SimlockError<"DAEMON_STARTUP_FAILED"> {
  return new SimlockError("DAEMON_STARTUP_FAILED", "transport", message, {});
}

/** why: a stopping daemon keeps its connections until its work is done, so the end of the one the restart was asked on is the end of that daemon, whatever answers the socket by then. */
async function lookAtOld(
  { environment }: CommandContext,
  asked: SimlockAdminClient,
): Promise<OldDaemon> {
  const answer = asked.updateDaemon({ query: true }).then(
    (): OldDaemon => "answers",
    (error: unknown): OldDaemon =>
      isSimlockError(error) && error.code === "DAEMON_CONNECTION_LOST" ? "gone" : "stopping",
  );
  return (await answeredSoon(environment, answer)) ?? "stopping";
}

async function lookAtNew({ environment, token }: CommandContext): Promise<NewDaemon> {
  const seen = await askDaemon<NewDaemon>(
    environment,
    token,
    async (client) => {
      const status = await client.getStatus();
      const { health } = status.daemon;
      if (health === "running") return { state: "running", status };
      return { state: health === "starting" ? "starting" : "gone" };
    },
    async (error) => {
      if (await environment.isDaemonAbsent(error)) return { state: "gone" };
      if (!isSimlockError(error)) return { state: "unknown" };
      // why: a daemon of a release with no protocol in common answers, so it is back.
      if (error.code === "PROTOCOL_VERSION_UNSUPPORTED") return { state: "running" };
      const leaving = error.code === "DAEMON_STOPPING" || error.code === "DAEMON_CONNECTION_LOST";
      return { state: leaving ? "gone" : "unknown" };
    },
    ASK_LIMIT_MS,
  );
  return seen ?? { state: "unknown" };
}

class RestartWait {
  readonly #startedAt: number;
  #old: OldDaemon = "answers";
  #oldSince: number;
  #recorded = false;
  #said: string | undefined;

  constructor(
    private readonly context: CommandContext,
    private readonly asked: SimlockAdminClient | undefined,
    private readonly before: RestartRecord | undefined,
    private readonly say: (line: string) => void,
  ) {
    // why: with no daemon to ask, the restart waited for is the one whose record was seen.
    if (asked === undefined) {
      this.#old = "gone";
      this.#recorded = true;
    }
    this.#startedAt = this.#oldSince = context.environment.clock.now();
  }

  /** why: `undefined` while the restart goes on. */
  async look(): Promise<Restarted | undefined> {
    // why: a helper writes its record before it stops the old daemon, so with the old daemon looked at first, no record means there was none by then.
    await this.#seeOld();
    const record = await this.#record();
    if (record?.failed !== undefined) {
      throw failed(`The daemon did not restart: ${withStop(record.failed)}`);
    }
    this.#checkLimit(record);
    const restarted = record?.live === true ? undefined : await this.#seeNew(record);
    if (restarted === undefined) this.#sayWhatIsAwaited();
    return restarted;
  }

  /** why: with the helper gone, or none to be seen, the daemons decide; one still starting may yet run. */
  async #seeNew(record: RestartRecord | undefined): Promise<Restarted | undefined> {
    const daemon = this.#old === "gone" ? await lookAtNew(this.context) : undefined;
    if (daemon?.state === "running") return { interrupted: false, status: daemon.status };
    if (daemon === undefined || daemon.state === "gone") this.#failIfEnded(record);
    return undefined;
  }

  /** why: a helper that crashed leaves its record and only a good restart removes it, so without one a daemon ran and has gone since. Exit 1 all the same: what a script runs next needs a daemon. */
  #failIfEnded(record: RestartRecord | undefined): void {
    if (record !== undefined) throw this.#lost("The restart ended and no new daemon runs.");
    if (this.#recorded && this.#old === "gone") {
      throw this.#lost("The daemon restarted and has stopped since.");
    }
  }

  /** why: the record of an earlier restart says nothing about this one. A restart asked of a daemon that already restarts shares its helper, so a record seen before the request counts once the old daemon stops; one that ends while that daemon still answers was the helper that had started it. */
  async #record(): Promise<RestartRecord | undefined> {
    const record = await readRestartRecord(this.context);
    if (record === undefined) return undefined;
    if (record.pid === this.before?.pid) {
      if (!this.before.live) return undefined;
      if (this.#old === "answers") return record.live ? record : undefined;
    }
    this.#recorded = true;
    return record;
  }

  async #seeOld(): Promise<void> {
    if (this.#old === "gone" || this.asked === undefined) return;
    const old = await lookAtOld(this.context, this.asked);
    if (old !== this.#old) this.#oldSince = this.context.environment.clock.now();
    this.#old = old;
  }

  #checkLimit(record: RestartRecord | undefined): void {
    const now = this.context.environment.clock.now();
    const late = now - this.#startedAt >= RESTART_LIMIT_MS;
    const quiet = record === undefined && now - this.#oldSince >= NO_RECORD_LIMIT_MS[this.#old];
    if (late || quiet) throw this.#lost("The daemon did not restart in time.");
  }

  #lost(message: string): SimlockError<"DAEMON_STARTUP_FAILED"> {
    return failed(`${message} See ${followUp(this.context, "daemon logs")}`);
  }

  #sayWhatIsAwaited(): void {
    if (this.context.environment.clock.now() - this.#startedAt < QUIET_MS) return;
    const awaited =
      this.#old === "gone"
        ? "Waiting for the new daemon to start."
        : "Waiting for the old daemon to finish its work and stop.";
    if (awaited === this.#said) return;
    this.say(
      this.#said === undefined ? `${awaited} Ctrl-C stops waiting; the restart goes on.` : awaited,
    );
    this.#said = awaited;
  }
}

/** why: ADR 0099 §6: the restart is a detached helper's, and until it has ended it may still start a daemon, so a stop right after this command would be undone. */
export async function awaitRestart(
  context: CommandContext,
  asked: SimlockAdminClient | undefined,
  before: RestartRecord | undefined,
  say: (line: string) => void,
): Promise<Restarted> {
  const { environment } = context;
  const termination = waitForTermination(environment.signals);
  let waiting = true;
  const interrupted = termination.settled.then((): Restarted => {
    waiting = false;
    return { interrupted: true };
  });
  // why: a look still under way at Ctrl-C must not print after the command has said that it stopped.
  const wait = new RestartWait(context, asked, before, (line) => {
    if (waiting) say(line);
  });
  try {
    for (;;) {
      const ended = await Promise.race([interrupted, wait.look()]);
      if (ended !== undefined) return ended;
      await Promise.race([interrupted, environment.sleep(POLL_MS)]);
    }
  } finally {
    termination.dispose();
    void asked?.close().catch(() => undefined);
  }
}
