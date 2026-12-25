// why: the questions about this machine's own gateway. What they change is in `setup-gateway.ts` and
// `setup-gateway-join.ts`, which the flags use too.
import { ServiceFailedError } from "../ports/service/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { userForHint, waitingUntil } from "./daemon-service.js";
import { escapeControl as esc } from "./escape.js";
import { InterruptedError } from "./interrupted.js";
import { OtherReleaseError } from "./other-release.js";
import type { Choice, Prompts } from "./prompts.js";
import { shownOnce, workerCommand } from "./setup-as-gateway.js";
import {
  firstNotes,
  joinOwnGateway,
  planOwnJoin,
  readOwnJoin,
  type OwnJoin,
  type OwnOutcome,
} from "./setup-gateway-join.js";
import {
  askGateway,
  changeGatewayStart,
  checkPublicUrl,
  gatewayAccess,
  lookAtGateway,
  makeTokens,
  plainPublicUrl,
  proxyExample,
  publicUrlProblem,
  readGatewayPlan,
  runGateway,
  type AskedToken,
  type GatewayPlan,
  type GatewayStart,
  type RunningGateway,
} from "./setup-gateway.js";
import { joining, NotRestoredError, shownAddress } from "./setup-join.js";
import { readBusy } from "./setup-worker.js";
import { mayRestart, shellWord } from "./setup-wizard-join.js";
import type { CommandContext } from "./tree.js";

/** why: what a visit of the wizard hands to these questions and gets back from them. */
interface Part {
  readonly prompts: Prompts;
  readonly summary: (readonly [name: string, value: string])[];
  readonly flags: string[];
  failed: boolean;
}

export interface OwnGateway extends RunningGateway {
  readonly start: GatewayStart;
}

const STARTS: Readonly<Record<GatewayStart, string>> = {
  login: "when you log in",
  never: "when you start it: simlock --gateway daemon start",
};

/** why: read before anything starts, because the gateway may move and the worker starts again. */
export async function readOwn(
  prompts: Prompts,
  worker: CommandContext,
  gateway: CommandContext,
): Promise<OwnJoin> {
  const own = await prompts.look(async (stopped) => {
    const looking = waitingUntil(gateway, stopped);
    const before = await lookAtGateway(looking);
    return readOwnJoin(waitingUntil(worker, stopped), looking, before, undefined);
  });
  // why: the steps after this one have stops of their own.
  return { ...own, worker, gateway };
}

/** why: the start comes before the addresses, because a change of the service starts the gateway again and it may then answer elsewhere. */
export async function setUpGateway(
  part: Part,
  gateway: CommandContext,
  { withWorker }: { readonly withWorker: boolean },
): Promise<OwnGateway> {
  const { prompts, summary } = part;
  const used = gateway.environment.daemonHome.gatewayPresent;
  const before = await prompts.look((stopped) => lookAtGateway(waitingUntil(gateway, stopped)));
  const first = await prompts.work(
    before === undefined ? "Starting the gateway" : "Looking at the gateway",
    (stopped) => runGateway(waitingUntil(gateway, stopped), before, { settle: withWorker }),
    { yields: true },
  );
  if (first.result.reason !== undefined) prompts.info([esc(withStop(first.result.reason))]);
  prompts.gap();
  const { running, start } = await askGatewayStart(part, gateway, {
    running: first,
    used,
    withWorker,
  });
  const { url } = running;
  summary.push(["Gateway", `runs at ${esc(url)}`]);
  const publicUrl = await askPublicUrl(part, gateway, url, !withWorker);
  const { tokens } = await prompts.look((stopped) =>
    askGateway(waitingUntil(gateway, stopped), (client) => client.listTokens()),
  );
  await askToken(part, gateway, {
    role: "operator",
    question: "Make an operator token, for the console and for you on other machines?",
    present: !tokens.some(({ role }) => role === "operator"),
    hint: "Such as alex-laptop",
  });
  const label = await askToken(part, gateway, {
    role: "worker",
    question: "Make a join token, for a worker on another machine?",
    present: false,
    hint: "Such as mac-mini-2",
  });
  if (label !== undefined) {
    prompts.say(...workerCommand(gateway, { publicUrl, url }, label).map((line) => `  ${line}`));
    prompts.gap();
  }
  return { ...running, left: first.left ?? running.left, start };
}

async function askPublicUrl(
  part: Part,
  gateway: CommandContext,
  url: string,
  alone: boolean,
): Promise<string | undefined> {
  const { flags, prompts, summary } = part;
  const wanted = await prompts.confirm(
    "Will other machines reach this gateway?",
    alone,
    "They need an https:// address, which a proxy in front of the gateway gives it.",
  );
  if (!wanted) return undefined;
  const typed = await prompts.text("Public address", {
    hint: "Such as https://gateway.example.com",
    problem: (text) => {
      const problem = publicUrlProblem(text);
      return problem === undefined ? undefined : `This ${problem}.`;
    },
  });
  const publicUrl = plainPublicUrl(typed);
  const { outcome, reason = "" } = await prompts.work(
    "Checking the public address",
    () => checkPublicUrl(gateway, publicUrl),
    { stoppable: true },
  );
  const answers = outcome !== "failed";
  if (!answers) {
    part.failed = true;
    prompts.failure("The public address did not answer", esc(withStop(reason)));
    prompts.info(proxyExample(publicUrl, url));
  }
  prompts.gap();
  summary.push(["Public", `${esc(publicUrl)}${answers ? "" : ", which did not answer yet"}`]);
  const windows = gateway.environment.hostPlatform === "win32";
  flags.push(`--public-url ${shellWord(esc(publicUrl), windows)}`);
  return publicUrl;
}

/** why: a secret is on the screen as soon as it is made, so nothing that happens later can lose it. */
async function askToken(
  part: Part,
  gateway: CommandContext,
  {
    hint,
    present,
    question,
    role,
  }: {
    readonly role: AskedToken["role"];
    readonly question: string;
    readonly present: boolean;
    readonly hint: string;
  },
): Promise<string | undefined> {
  const { flags, prompts } = part;
  if (!(await prompts.confirm(question, present))) return undefined;
  const operator = role === "operator";
  const label = await prompts.text(operator ? "Name of the operator token" : "Name of the worker", {
    hint,
  });
  const [made] = await prompts.work("Making the token", () =>
    makeTokens(gateway, [{ role, label }]),
  );
  if (made === undefined || "error" in made) {
    part.failed = true;
    prompts.failure("The token was not made", esc(withStop(errorMessage(made?.error))));
    prompts.gap();
    return undefined;
  }
  prompts.say(...shownOnce(operator ? "Operator" : "Join", made).map((line) => `  ${line}`));
  prompts.gap();
  const windows = gateway.environment.hostPlatform === "win32";
  flags.push(`--new-${operator ? "operator" : "join"}-token ${shellWord(esc(label), windows)}`);
  return label;
}

async function joinOwn(
  { prompts }: Part,
  own: OwnJoin,
  running: OwnGateway,
): Promise<OwnOutcome | "not-now"> {
  const { present, worker } = own;
  const plan = await prompts.look((stopped) => planOwnJoin(own, running, stopped));
  const told = firstNotes(own, plan, running.url);
  if (told.length > 0) prompts.info(told.map(esc));
  const busy = plan.restarts
    ? await prompts.look((stopped) => readBusy(waitingUntil(worker, stopped)))
    : undefined;
  if (busy !== undefined && !(await mayRestart({ prompts }, busy))) return "not-now";
  const said = new Set<string>();
  const say = (notes: readonly string[]): void => notes.forEach((note) => said.add(note));
  const done = await joining(
    worker,
    present,
    (change) =>
      prompts.work(
        "Joining the gateway",
        (stopped) => joinOwnGateway(own, change, running.url, plan, { busy, stopped, say }),
        { yields: true, result: ({ outcome }) => (outcome.joined ? "connected" : "") },
      ),
    (putBack) =>
      prompts.work("Putting the old settings back", putBack, { undoes: true, yields: true }),
  );
  if (done.outcome.joined) {
    const more = [...said].filter((note) => !told.includes(note));
    if (more.length > 0) prompts.info(more.map(esc));
  }
  return done;
}

export async function askOwnJoin(part: Part, own: OwnJoin, running: OwnGateway): Promise<void> {
  const { prompts, summary } = part;
  let why: string;
  try {
    const done = await joinOwn(part, own, running);
    if (done !== "not-now" && done.outcome.joined) {
      summary.push(["Worker", `connected to ${esc(shownAddress(done.answer.url))}`]);
      return;
    }
    why = done === "not-now" || done.outcome.joined ? "It was not restarted" : done.outcome.reason;
  } catch (error: unknown) {
    if (error instanceof InterruptedError || error instanceof NotRestoredError) throw error;
    why = errorMessage(error);
  }
  part.failed = true;
  prompts.failure("This worker did not join", esc(withStop(why)));
  summary.push(["Worker", "not joined. Run simlock setup again"]);
}

function lingerHint(prompts: Prompts, gateway: CommandContext): void {
  const { manager, user } = gatewayAccess(gateway);
  if (manager.manager !== "systemd") return;
  const linger = `  loginctl enable-linger ${userForHint(user)}`;
  prompts.info(["To start it without a login too, run:", linger], prompts.dim);
}

/** why: says whether the gateway was restarted for it. `undefined` brings the question back: the service is as it was, and another answer may work. */
async function changedStart(
  { prompts }: Part,
  gateway: CommandContext,
  { plan, start }: Pick<StartChange, "plan" | "start">,
): Promise<{ readonly restarted: boolean } | undefined> {
  let restarted = false;
  try {
    await prompts.work(
      start === "never" ? "Removing the gateway's service" : "Installing the gateway's service",
      (stopped) =>
        changeGatewayStart(waitingUntil(gateway, stopped), plan, start, () => {
          restarted = true;
        }),
      { yields: true, result: () => (start === "never" ? "" : `starts ${STARTS[start]}`) },
    );
    return { restarted };
  } catch (error: unknown) {
    if (!(error instanceof ServiceFailedError) || error instanceof OtherReleaseError) throw error;
    prompts.failure("The service was not changed", esc(withStop(errorMessage(error))));
    prompts.info(["Choose another way, or try again."]);
    prompts.gap();
    return undefined;
  }
}

async function tookGatewayStart(
  part: Part,
  gateway: CommandContext,
  { plan, running, start }: StartChange,
): Promise<RunningGateway | undefined> {
  const { prompts } = part;
  const before = await prompts.look((stopped) => lookAtGateway(waitingUntil(gateway, stopped)));
  if (start === plan.start && plan.sound) {
    // why: an answer before this one may have failed and left the gateway down.
    if (before !== undefined) return running;
    return prompts.work(
      "Starting the gateway",
      (stopped) => runGateway(waitingUntil(gateway, stopped), before, { settle: false }),
      { yields: true },
    );
  }
  prompts.info(["This restarts the gateway. Workers join again by themselves."]);
  const changed = await changedStart(part, gateway, { plan, start });
  if (changed === undefined) return undefined;
  if (start === "login") lingerHint(prompts, gateway);
  const now = await prompts.work(
    "Looking at the gateway",
    (stopped) => runGateway(waitingUntil(gateway, stopped), before, { ...changed, settle: false }),
    { yields: true },
  );
  prompts.info([esc(withStop(now.result.reason ?? ""))]);
  return now;
}

interface StartChange {
  readonly plan: GatewayPlan;
  readonly start: GatewayStart;
  readonly running: RunningGateway;
}

function gatewayStartChoices(
  { refused, sound, start }: GatewayPlan,
  withWorker: boolean,
): readonly Choice<GatewayStart>[] {
  const restarts = (hint: string | undefined, choice: GatewayStart): string | undefined =>
    choice === start && sound
      ? hint
      : [hint, "restarts the gateway"].filter((part) => part !== undefined).join("; ");
  return [
    {
      value: "login",
      label: "When you log in",
      hint: refused ?? restarts("no password needed", "login"),
      refused: start === "login" ? undefined : refused,
    },
    {
      value: "never",
      label: "Only when you start it",
      hint: restarts(
        withWorker ? "an agent that needs this worker starts it too" : undefined,
        "never",
      ),
    },
  ];
}

export async function askGatewayStart(
  part: Part,
  gateway: CommandContext,
  asked: {
    readonly running: RunningGateway;
    /** why: whether a gateway was here before, so that starting it by hand is an answer and not just what a new machine does. */
    readonly used: boolean;
    readonly withWorker: boolean;
  },
): Promise<{ readonly start: GatewayStart; readonly running: RunningGateway }> {
  const { prompts } = part;
  for (;;) {
    const plan = await readGatewayPlan(gateway);
    const start = await prompts.select<GatewayStart>(
      "When should Simlock start?",
      gatewayStartChoices(plan, asked.withWorker),
      plan.start === "never" && !asked.used ? "login" : plan.start,
    );
    const running = await tookGatewayStart(part, gateway, { plan, start, running: asked.running });
    if (running === undefined) continue;
    prompts.gap();
    return { start, running };
  }
}

export function sumUpStart({ flags, summary }: Part, start: GatewayStart): void {
  summary.push(["Starts", STARTS[start]]);
  if (start === "login") flags.push("--start-at-login");
}
