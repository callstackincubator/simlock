// why: how the worker of this machine joins the gateway of this machine. `setup-join.ts` writes, tries and
// puts back the settings as for any gateway; what is added here is the token, which setup makes and nobody sees.
import type { SimlockAdminClient } from "../admin/index.js";
import { askDaemon } from "./daemon-service.js";
import { InterruptedError } from "./interrupted.js";
import {
  askGateway,
  askRunning,
  revokeMade,
  uplinkOf,
  type GatewayAddress,
} from "./setup-gateway.js";
import {
  keepsAddress,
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
  /** why: the join that is there when it is one to this gateway already, at whatever address. */
  readonly stays: JoinAnswer | undefined;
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
  const { token, url } = present;
  const same = { worker, gateway, present, label };
  // why: a gateway that will answer elsewhere after its restart loses a worker that keeps the address.
  if (url === undefined || token === undefined || before?.url !== before?.next) {
    return { ...same, stays: undefined };
  }
  const here =
    before !== undefined &&
    (keepsAddress(present, { url: uplinkOf(before.url) }) || (await isConnected(worker, gateway)));
  return { ...same, stays: here ? { url, token, label } : undefined };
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

/** why: the gateway ties a worker to one live token, so the one it has is used again where the worker still holds it. */
async function presentAnswer(
  { gateway, label, present, stays }: OwnJoin,
  url: string,
  hasToken: boolean,
): Promise<JoinAnswer | undefined> {
  if (stays !== undefined) return stays;
  const { token } = present;
  if (token === undefined) return undefined;
  if (present.url !== undefined && keepsAddress(present, { url: uplinkOf(url) })) {
    return { url: present.url, token, label };
  }
  return hasToken && (await knowsToken(gateway, url, token))
    ? { url: uplinkOf(url), token, label }
    : undefined;
}

interface Attempt {
  /** why: what the worker was doing when the person agreed to a restart. */
  readonly busy?: string | undefined;
  readonly stopped?: AbortSignal;
}

/** why: every way out but a worker that is connected takes back the token made here, also a signal, because the caller holds signals until this ends. */
async function joinWithNewToken(
  { gateway, label, present, worker }: OwnJoin,
  change: JoinChange,
  url: string,
  useless: readonly string[],
  attempt: Attempt,
): Promise<JoinOutcome> {
  const made = await askGateway(gateway, (client) =>
    client.createToken({ role: "worker", label: label ?? present.label ?? TOKEN_LABEL }),
  );
  let joined = false;
  try {
    if (attempt.stopped?.aborted === true) throw new InterruptedError();
    // why: the worker does not hold these any more, and while one lives the gateway refuses the worker a second.
    for (const id of useless) await askGateway(gateway, (client) => client.revokeToken({ id }));
    const answer = { url: uplinkOf(url), token: made.secret, label };
    const outcome = await change.join(answer, { ...attempt, readBusy: () => readBusy(worker) });
    joined = outcome.joined;
    return outcome;
  } finally {
    if (!joined) await revokeMade(gateway, made.token.id);
  }
}

export async function joinOwnGateway(
  own: OwnJoin,
  change: JoinChange,
  url: string,
  attempt: Attempt = {},
): Promise<JoinOutcome> {
  const { gateway, worker } = own;
  const [self] = (await askRunning(worker, (client) => client.listWorkers()))?.workers ?? [];
  if (self === undefined) throw new Error("The worker does not run");
  const { tokens } = await askGateway(gateway, (client) => client.listTokens());
  const held = tokens.filter(({ role, workerId }) => role === "worker" && workerId === self.id);
  const present = await presentAnswer(own, url, held.length > 0);
  if (present !== undefined) {
    const outcome = await change.join(present, { ...attempt, readBusy: () => readBusy(worker) });
    if (outcome.joined || outcome.refused !== true) return outcome;
  }
  return joinWithNewToken(
    own,
    change,
    url,
    held.map(({ id }) => id),
    attempt,
  );
}
