// why: how the worker of this machine joins the gateway of this machine. `setup-join.ts` writes, tries and
// puts back the settings as for any gateway; what is added here is the token, which setup makes and nobody sees.
import type { SimlockAdminClient } from "../admin/index.js";
import { isLoopbackHost } from "../shared/loopback-host/index.js";
import { askDaemon } from "./daemon-service.js";
import { InterruptedError } from "./interrupted.js";
import {
  askGateway,
  askRunning,
  createToken,
  revokeMade,
  uplinkOf,
  type GatewayAddress,
  type RunningGateway,
} from "./setup-gateway.js";
import {
  readJoin,
  type JoinAnswer,
  type JoinChange,
  type JoinOutcome,
  type PresentJoin,
} from "./setup-join.js";
import { readBusy } from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const LOOK_LIMIT_MS = 5_000;
/** why: tells the operator what the token is for, in the list of tokens. */
const TOKEN_LABEL = "this machine";

export interface OwnJoin {
  readonly worker: CommandContext;
  readonly gateway: CommandContext;
  readonly present: PresentJoin;
  /** why: whether this gateway had the worker connected when setup began, at whatever address. */
  readonly connected: boolean;
  readonly label: string | undefined;
}

async function workersOf({ environment, token }: CommandContext) {
  const list = (client: SimlockAdminClient) => client.listWorkers();
  const answer = await askDaemon(environment, token, list, () => null, LOOK_LIMIT_MS);
  return answer?.workers ?? [];
}

/** why: a worker may have joined its own gateway by a public address, so the gateway is asked for the worker and the addresses are not compared. */
async function isConnected(worker: CommandContext, gateway: CommandContext): Promise<boolean> {
  const [own] = await workersOf(worker);
  if (own === undefined) return false;
  return (await workersOf(gateway)).some(
    ({ connection, id }) => id === own.id && connection === "connected",
  );
}

export async function readOwnJoin(
  worker: CommandContext,
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  label: string | undefined,
): Promise<OwnJoin> {
  const present = await readJoin(worker);
  const connected =
    before !== undefined && present.url !== undefined && (await isConnected(worker, gateway));
  return { worker, gateway, present, connected, label };
}

/** why: `ws://localhost` and `ws://127.0.0.1` are one address of a gateway on this machine. */
function reaches(present: string, gatewayUrl: string): boolean {
  try {
    const plain = (text: string): string => {
      const url = new URL(text);
      const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
      return `${url.protocol}//${host}:${url.port}${url.pathname.replace(/\/+$/, "")}`;
    };
    return plain(present) === plain(uplinkOf(gatewayUrl));
  } catch {
    return false;
  }
}

function isOnThisMachine(address: string): boolean {
  return URL.canParse(address) && isLoopbackHost(new URL(address).hostname);
}

/** why: asked before anything changes, for a worker in use. A gateway that is down cannot say yet, so a loopback join gets the benefit: a join that must change is then refused at its own step. */
export function mayStay(
  { connected, label, present }: OwnJoin,
  before: GatewayAddress | undefined,
): boolean {
  const { url } = present;
  if (url === undefined || (label !== undefined && label !== present.label)) return false;
  if (before === undefined) return isOnThisMachine(url);
  return before.url === before.next && (connected || reaches(url, before.url));
}

/** why: a gateway answers a join token with 403 on every route and a token it does not know with 401, so this tells whether the worker's present token is one of this gateway. */
async function knowsToken(
  { environment }: CommandContext,
  url: string,
  token: string,
): Promise<boolean> {
  const { status } = await environment.httpJson.get(`${url}/v1/identity`, token);
  if (status === 401 || status === 403) return status === 403;
  throw new Error(`The gateway answered HTTP ${String(status)} to a question about a token`);
}

export interface OwnPlan {
  /** why: what to join with, in this order, before a new token is made: the join that is there first, then its token at the gateway's own address. Empty when the worker belongs to no gateway or to another one. */
  readonly answers: readonly JoinAnswer[];
  /** why: tokens the gateway ties to this worker, and while one lives it refuses the worker a second. */
  readonly held: readonly string[];
}

/** why: asked when the gateway runs, because one that was stopped cannot say which workers are its own. */
export async function planOwnJoin(
  { connected, gateway, label, present, worker }: OwnJoin,
  { fresh, url }: Pick<RunningGateway, "fresh" | "url">,
): Promise<OwnPlan> {
  const [self] = (await askRunning(worker, (client) => client.listWorkers()))?.workers ?? [];
  if (self === undefined) throw new Error("The worker does not run");
  const { tokens } = await askGateway(gateway, (client) => client.listTokens());
  const held = tokens
    .filter(({ role, workerId }) => role === "worker" && workerId === self.id)
    .map(({ id }) => id);
  const { token, url: address } = present;
  if (token === undefined || address === undefined) return { answers: [], held };
  const stay: JoinAnswer = { url: address, token, label };
  if (reaches(address, url) || (connected && !fresh)) return { answers: [stay], held };
  if (held.length === 0 || !(await knowsToken(gateway, url, token))) return { answers: [], held };
  const move: JoinAnswer = { url: uplinkOf(url), token, label, sameGateway: true };
  // why: a proxy may lead to this gateway again once it is up, while an old port of this machine leads nowhere.
  return { answers: fresh && !isOnThisMachine(address) ? [stay, move] : [move], held };
}

/** why: the first join that is tried, which is what a person is told before it. */
export function firstAnswer({ label }: OwnJoin, { answers }: OwnPlan, url: string): JoinAnswer {
  return answers[0] ?? { url: uplinkOf(url), token: "", label };
}

interface Attempt {
  /** why: what the worker was doing when the person agreed to a restart. */
  readonly busy?: string | undefined;
  readonly stopped?: AbortSignal;
}

export interface OwnOutcome {
  readonly outcome: JoinOutcome;
  /** why: the join that was tried last. Its token is not for any output. */
  readonly answer: JoinAnswer;
}

/** why: every way out but a worker that is connected takes back the token made here, also a signal, because the caller holds signals until this ends. */
async function joinWithNewToken(
  { gateway, label, present, worker }: OwnJoin,
  change: JoinChange,
  url: string,
  { answers, held }: OwnPlan,
  attempt: Attempt,
): Promise<OwnOutcome> {
  const made = await createToken(gateway, {
    role: "worker",
    label: label ?? present.label ?? TOKEN_LABEL,
  });
  let joined = false;
  try {
    if (attempt.stopped?.aborted === true) throw new InterruptedError();
    // why: the worker does not hold these any more, and while one lives the gateway refuses the worker a second.
    for (const id of held) await askGateway(gateway, (client) => client.revokeToken({ id }));
    const answer: JoinAnswer = {
      url: uplinkOf(url),
      token: made.secret,
      label,
      ...(answers.length > 0 ? { sameGateway: true as const } : {}),
    };
    const outcome = await change.join(answer, { ...attempt, readBusy: () => readBusy(worker) });
    joined = outcome.joined;
    return { outcome, answer };
  } finally {
    if (!joined) await revokeMade(gateway, made.token.id);
  }
}

export async function joinOwnGateway(
  own: OwnJoin,
  change: JoinChange,
  url: string,
  plan: OwnPlan,
  attempt: Attempt = {},
): Promise<OwnOutcome> {
  let last: OwnOutcome | undefined;
  for (const answer of plan.answers) {
    const outcome = await change.join(answer, {
      ...attempt,
      readBusy: () => readBusy(own.worker),
    });
    last = { outcome, answer };
    if (outcome.joined) return last;
  }
  if (last !== undefined && !last.outcome.joined && last.outcome.refused !== true) return last;
  return joinWithNewToken(own, change, url, plan, attempt);
}
