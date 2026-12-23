// why: the questions about this machine's own gateway. What they change is in `setup-gateway.ts` and
// `setup-gateway-join.ts`, which the flags use too.
import { ServiceFailedError } from "../ports/service/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { userForHint } from "./daemon-service.js";
import { escapeControl as esc } from "./escape.js";
import { InterruptedError } from "./interrupted.js";
import { OtherReleaseError } from "./other-release.js";
import type { Choice, Prompts } from "./prompts.js";
import { shownOnce, workerCommand } from "./setup-as-gateway.js";
import { joinOwnGateway, readOwnJoin, type OwnJoin } from "./setup-gateway-join.js";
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
  uplinkOf,
  type AskedToken,
  type GatewayPlan,
  type GatewayStart,
} from "./setup-gateway.js";
import {
  isJoinedAs,
  joining,
  joinNotes,
  NotRestoredError,
  shownAddress,
  type JoinOutcome,
} from "./setup-join.js";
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

export interface OwnGateway {
  readonly url: string;
  /** why: whether a gateway was here before, so that starting it by hand is an answer and not just what a new machine does. */
  readonly used: boolean;
}

const STARTS: Readonly<Record<GatewayStart, string>> = {
  login: "when you log in",
  never: "when you start it: simlock --gateway daemon start",
};

/** why: read before anything starts, because the gateway may move and the worker starts again. */
export async function readOwn(worker: CommandContext, gateway: CommandContext): Promise<OwnJoin> {
  return readOwnJoin(worker, gateway, await lookAtGateway(gateway), undefined);
}

export async function setUpGateway(
  part: Part,
  gateway: CommandContext,
  options: { readonly settle: boolean },
): Promise<OwnGateway> {
  const { prompts, summary } = part;
  const used = gateway.environment.daemonHome.gatewayPresent;
  const before = await lookAtGateway(gateway);
  const { result, url } = await prompts.work(
    before === undefined ? "Starting the gateway" : "Looking at the gateway",
    () => runGateway(gateway, before, options),
  );
  if (result.reason !== undefined) prompts.info([esc(withStop(result.reason))]);
  prompts.gap();
  summary.push(["Gateway", `runs at ${esc(url)}`]);
  const publicUrl = await askPublicUrl(part, gateway, url, !options.settle);
  const { tokens } = await askGateway(gateway, (client) => client.listTokens());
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
  return { url, used };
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
  const { outcome, reason = "" } = await prompts.work("Checking the public address", () =>
    checkPublicUrl(gateway, publicUrl),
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
  { url }: OwnGateway,
): Promise<JoinOutcome | "not-now"> {
  const { present, stays, worker } = own;
  const settled = stays !== undefined && isJoinedAs(present, stays);
  if (!settled) {
    const notes = joinNotes(present, { url: uplinkOf(url), token: "" });
    if (notes.length > 0) prompts.info(notes);
  }
  const busy = settled ? undefined : await readBusy(worker);
  if (busy !== undefined && !(await mayRestart({ prompts }, busy))) return "not-now";
  return joining(
    worker,
    present,
    (change) =>
      prompts.work(
        "Joining the gateway",
        (stopped) => joinOwnGateway(own, change, url, { busy, stopped }),
        { yields: true, result: ({ joined }) => (joined ? "connected" : "") },
      ),
    (putBack) => prompts.work("Putting the old settings back", putBack, { undoes: true }),
  );
}

export async function askOwnJoin(part: Part, own: OwnJoin, running: OwnGateway): Promise<void> {
  const { prompts, summary } = part;
  let why: string;
  try {
    const outcome = await joinOwn(part, own, running);
    if (outcome !== "not-now" && outcome.joined) {
      const address = own.stays === undefined ? uplinkOf(running.url) : own.stays.url;
      summary.push(["Worker", `connected to ${esc(shownAddress(address))}`]);
      return;
    }
    why = outcome === "not-now" ? "It was not restarted" : outcome.reason;
  } catch (error: unknown) {
    if (error instanceof InterruptedError || error instanceof NotRestoredError) throw error;
    why = errorMessage(error);
  }
  part.failed = true;
  prompts.failure("This worker did not join", esc(withStop(why)));
  summary.push(["Worker", "not joined. Run simlock setup again"]);
}

/** why: false brings the question back: the service is as it was, and another answer may work. */
async function tookGatewayStart(
  { prompts }: Part,
  gateway: CommandContext,
  plan: GatewayPlan,
  start: GatewayStart,
): Promise<boolean> {
  if (start === plan.start && plan.sound) return true;
  try {
    await prompts.work(
      start === "never" ? "Removing the gateway's service" : "Installing the gateway's service",
      () => changeGatewayStart(gateway, plan, start),
      { result: () => (start === "never" ? "" : `starts ${STARTS[start]}`) },
    );
  } catch (error: unknown) {
    if (!(error instanceof ServiceFailedError) || error instanceof OtherReleaseError) throw error;
    prompts.failure("The service was not changed", esc(withStop(errorMessage(error))));
    prompts.info(["Choose another way, or try again."]);
    prompts.gap();
    return false;
  }
  const { manager, user } = gatewayAccess(gateway);
  if (start === "login" && manager.manager === "systemd") {
    const linger = `  loginctl enable-linger ${userForHint(user)}`;
    prompts.info(["To start it without a login too, run:", linger], prompts.dim);
  }
  return true;
}

function gatewayStartChoices(
  { refused, start }: GatewayPlan,
  withWorker: boolean,
): readonly Choice<GatewayStart>[] {
  return [
    {
      value: "login",
      label: "When you log in",
      hint: refused ?? "no password needed",
      refused: start === "login" ? undefined : refused,
    },
    {
      value: "never",
      label: "Only when you start it",
      hint: withWorker ? "an agent that needs this worker starts it too" : undefined,
    },
  ];
}

export async function askGatewayStart(
  part: Part,
  gateway: CommandContext,
  { used }: OwnGateway,
  worker: ((start: GatewayStart) => Promise<boolean>) | undefined,
): Promise<void> {
  const { flags, prompts, summary } = part;
  for (;;) {
    const plan = await readGatewayPlan(gateway);
    const start = await prompts.select<GatewayStart>(
      "When should Simlock start?",
      gatewayStartChoices(plan, worker !== undefined),
      plan.start === "never" && !used ? "login" : plan.start,
    );
    if (!(await tookGatewayStart(part, gateway, plan, start))) continue;
    if (worker !== undefined && !(await worker(start))) continue;
    prompts.gap();
    summary.push(["Starts", STARTS[start]]);
    if (start === "login") flags.push("--start-at-login");
    return;
  }
}
