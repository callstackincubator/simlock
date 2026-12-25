import type { SimlockAdminClient } from "../../admin/index.js";
import { isSimlockError, SimlockError } from "../../contract/errors/index.js";
import { checkDowngrade } from "../../contract/grammar/index.js";
import { updateRequestedVersionSchema } from "../../contract/index.js";
import { commandArgs, UsageError, writeResult } from "../args.js";
import { connectDaemonClient } from "../connect.js";
import { escapeControl } from "../escape.js";
import { updateStatusLines } from "../format.js";
import { followUp } from "../follow-up.js";
import { waitForTermination } from "../termination.js";
import type { CommandContext } from "../tree.js";
import { withStop } from "../../shared/error-message/index.js";

const POLL_MS = 1_000;
// why: above every wait of an updater that goes on without the daemon: a download, the install from it and a start.
const COME_BACK_MS = 20 * 60_000;
const USAGE =
  "Usage: simlock update [--version <version>] [--allow-downgrade] [--force] [--json]\n";
const ROLLOUT_USAGE = "Usage: simlock update <status|pause|resume|now> [--json]\n";

type Answer = Awaited<ReturnType<SimlockAdminClient["updateDaemon"]>>;
type UpdateState = NonNullable<Answer["update"]>;

interface Followed {
  readonly answer: Answer;
  readonly interrupted?: true;
}

function plural(count: number): string {
  return `${count} ${count === 1 ? "lease" : "leases"}`;
}

function upToDateMessage(answer: Answer, version: string | undefined): string {
  if (version !== undefined) return `simlock ${escapeControl(answer.version)} is already running`;
  if (answer.resolved === answer.version)
    return `simlock ${escapeControl(answer.version)} is already the latest`;
  return `simlock ${escapeControl(answer.version)} is newer than the latest (${escapeControl(String(answer.resolved))}). Use --version with --allow-downgrade to go back.`;
}

function progressLine(update: UpdateState, first: boolean, context: CommandContext): string {
  if (update.stage === "installing") return `Installing simlock@${escapeControl(update.to)}`;
  if (update.stage === "restarting") return "Restarting the daemon";
  const base = `Waiting for ${plural(update.leases)} to end.`;
  return first
    ? `${base} Ctrl-C stops following; ${followUp(context, "update --force")} stops waiting.`
    : base;
}

class Follower {
  #client: SimlockAdminClient;
  #stopped = false;
  #shown = "";
  #lastAnswerAt: number;

  constructor(
    client: SimlockAdminClient,
    private readonly context: CommandContext,
    private readonly say: (line: string) => void,
    private readonly termination: ReturnType<typeof waitForTermination>,
  ) {
    this.#client = client;
    this.#lastAnswerAt = context.environment.clock.now();
    void termination.settled.then(() => {
      this.#stopped = true;
    });
  }

  async follow(first: Answer): Promise<Followed> {
    if (first.update !== null)
      this.say(
        `Updating simlock ${escapeControl(first.update.from)} → ${escapeControl(first.update.to)}`,
      );
    let current: Answer | undefined = first;
    while (current?.update != null) {
      this.#show(current.update);
      await this.#pause();
      current = this.#stopped ? undefined : await this.#poll();
    }
    return current === undefined ? { answer: first, interrupted: true } : { answer: current };
  }

  close(): Promise<void> {
    return this.#client.close().catch(() => undefined);
  }

  #show(update: UpdateState): void {
    const key = update.stage === "waiting" ? `waiting ${update.leases}` : update.stage;
    if (key === this.#shown) return;
    this.say(progressLine(update, this.#shown === "", this.context));
    this.#shown = key;
  }

  async #pause(): Promise<void> {
    await Promise.race([this.context.environment.sleep(POLL_MS), this.termination.settled]);
  }

  async #poll(): Promise<Answer | undefined> {
    try {
      const answer = await this.#client.updateDaemon({ query: true });
      this.#lastAnswerAt = this.context.environment.clock.now();
      return this.#stopped ? undefined : answer;
    } catch (error: unknown) {
      if (isSimlockError(error) && error.kind !== "transport") throw error;
      await this.close();
      if (this.#shown !== "restarting") this.say("Restarting the daemon");
      this.#shown = "restarting";
      return this.#reconnect();
    }
  }

  async #reconnect(): Promise<Answer | undefined> {
    for (;;) {
      await this.#pause();
      if (this.#stopped) return undefined;
      try {
        // why: each pass opens its own connection, so the one before it is closed first and none outlives the command.
        await this.close();
        this.#client = await connectDaemonClient(this.context.environment, this.context.token, {
          launch: false,
        });
        const answer = await this.#client.updateDaemon({ query: true });
        this.#lastAnswerAt = this.context.environment.clock.now();
        // why: a daemon still starting answers a query too, but its update result is not read yet, so only a running one has the last word.
        if (answer.health === "running") return answer;
      } catch {
        if (this.context.environment.clock.now() - this.#lastAnswerAt >= COME_BACK_MS)
          throw new GaveUp();
      }
    }
  }
}

class GaveUp extends Error {}

function parseUpdateArgs(argv: readonly string[]) {
  const values = commandArgs(argv, {
    "allow-downgrade": { type: "boolean" },
    force: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    version: { type: "string" },
  });
  const version = typeof values.version === "string" ? values.version : undefined;
  if (version !== undefined && !updateRequestedVersionSchema.safeParse(version).success) {
    throw new UsageError("--version takes a version, e.g. 0.4.0");
  }
  return {
    allowDowngrade: values["allow-downgrade"] === true,
    help: values.help === true,
    json: values.json === true,
    request: {
      ...(version === undefined ? {} : { version }),
      ...(values.force === true ? { force: true } : {}),
    },
    version,
  };
}

async function runRollout(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token } = context;
  const values = commandArgs(argv, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
  });
  if (values.help) {
    environment.stdout.write(ROLLOUT_USAGE);
    return 0;
  }
  const client = await connectDaemonClient(environment, token);
  try {
    const answer = await {
      status: () => client.updateStatus(),
      pause: () => client.pauseUpdates(),
      resume: () => client.resumeUpdates(),
      now: () => client.updateNow(),
    }[context.path[1] as "status" | "pause" | "resume" | "now"]();
    if (values.json) writeResult((value) => environment.stdout.write(value), answer);
    else {
      const resume = `simlock${context.daemonFlag === "gateway" ? " --gateway" : ""} update resume`;
      const lines = updateStatusLines(answer, environment.clock.now(), resume);
      environment.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  } finally {
    await client.close();
  }
}

async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token } = context;
  if (context.path[1] !== undefined) return runRollout(argv, context);
  const args = parseUpdateArgs(argv);
  if (args.help) {
    environment.stdout.write(USAGE);
    return 0;
  }
  const say = (line: string): void => {
    if (!args.json) environment.stdout.write(`${line}\n`);
  };
  const client = await connectDaemonClient(environment, token);
  const termination = waitForTermination(environment.signals);
  const follower = new Follower(client, context, say, termination);
  try {
    const checked = await checkDowngrade(
      args.request,
      args.allowDowngrade,
      () => client.updateDaemon({ query: true }),
      "To go back, add --allow-downgrade.",
    );
    if ("refusal" in checked) {
      throw new SimlockError("UPDATE_DOWNGRADE", "domain", checked.refusal, {});
    }
    const first = await client.updateDaemon(checked.request);
    if (first.upToDate) {
      if (args.json) writeResult((value) => environment.stdout.write(value), first);
      else say(upToDateMessage(first, args.version));
      return 0;
    }
    return finish(await follower.follow(first), first.update?.to, context, say, args.json);
  } catch (error: unknown) {
    if (!(error instanceof GaveUp)) throw error;
    say(`The daemon did not come back; run ${followUp(context, "status")}.`);
    return 1;
  } finally {
    termination.dispose();
    await follower.close();
  }
}

function finish(
  followed: Followed,
  to: string | undefined,
  context: CommandContext,
  say: (line: string) => void,
  json: boolean,
): number {
  const { environment } = context;
  const { answer } = followed;
  if (followed.interrupted === true) {
    say(`Stopped following. The update goes on; run ${followUp(context, "status")} to see it.`);
    return 0;
  }
  const failure = answer.lastUpdateFailure;
  const failed = failure !== null;
  if (json) {
    writeResult((value) => environment.stdout.write(value), answer);
  } else if (failed) {
    const reason = escapeControl(failure.message);
    say(
      failure.stage === "installing"
        ? `Update failed (installing): ${escapeControl(failure.message)}\nsimlock ${escapeControl(failure.from)} is still running and takes leases again.`
        : `Update failed (restarting): ${withStop(reason)} Rolled back to ${escapeControl(failure.from)}.`,
    );
  } else if (to !== undefined && answer.version !== to) {
    // why: a daemon started again during the install knows nothing of the update, which may still end on the new version.
    say(
      `simlock ${escapeControl(answer.version)} is running. The daemon was started again before the update to ${escapeControl(to)} ended; run ${followUp(context, "status")} to see which version runs.`,
    );
  } else {
    say(`simlock ${escapeControl(answer.version)} is running`);
  }
  return failed ? 1 : 0;
}

export { run };
