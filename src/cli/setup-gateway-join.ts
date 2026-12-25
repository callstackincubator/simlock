// why: how the worker of this machine joins the gateway of this machine. `setup-join.ts` writes, tries and
// puts back the settings as for any gateway; what is added here is the token, which setup makes and nobody sees.
import type { SimlockAdminClient } from "../admin/index.js";
import { ServiceFailedError } from "../ports/service/index.js";
import { withStop } from "../shared/error-message/index.js";
import { askDaemon, noticeTo, waitingUntil } from "./daemon-service.js";
import { followUp } from "./follow-up.js";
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
  awaitsRestart,
  busyJoin,
  isJoinedAs,
  isOnThisMachine,
  joinNotes,
  keepsAddress,
  readJoin,
  shownAddress,
  type JoinAnswer,
  type JoinChange,
  type JoinOutcome,
  type PresentJoin,
} from "./setup-join.js";
import { readBusy } from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const LOOK_LIMIT_MS = 5_000;
const LIST_LIMIT_MS = 60_000;
/** why: a worker says "connected" on a link that is gone for up to two pings of 15 s (`ports/ws-uplink`). Only a connection that outlives that is one to another gateway. */
const MISSING_LIMIT_MS = 40_000;
/** why: more time than this between two looks is a machine that slept or a clock that was set, and no wait. */
const LOOK_GAP_MS = 5_000;
const LIST_EVERY_MS = 200;
const SLOW_MS = 3_000;
/** why: tells the operator what the token is for, in the list of tokens. */
const TOKEN_LABEL = "this machine";

export interface OwnJoin {
  readonly worker: CommandContext;
  readonly gateway: CommandContext;
  readonly present: PresentJoin;
  /** why: whether this gateway had the worker connected when setup began, at whatever address, on the settings the file still has. */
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
  return isListed(await workersOf(gateway), own.id);
}

function isListed(
  workers: readonly { readonly connection?: string; readonly id: string }[],
  wanted: string,
): boolean {
  return workers.some(({ connection, id }) => id === wanted && connection === "connected");
}

export async function readOwnJoin(
  worker: CommandContext,
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  label: string | undefined,
): Promise<OwnJoin> {
  const present = await readJoin(worker);
  const connected =
    before !== undefined &&
    present.url !== undefined &&
    (await isConnected(worker, gateway)) &&
    (await askRunning(worker, async (client) => awaitsRestart(await client.getSettings()))) ===
      false;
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
  /** why: tokens the gateway ties to this worker, and while one lives it refuses the worker a second. */
  readonly held: readonly string[];
  /** why: worker tokens no worker has used yet, one of which may be this worker's. */
  readonly unused: readonly string[];
  /** why: what a new token would replace, when no join of the settings file can be tried. */
  readonly oldGateway?: "same";
  /** why: the join the settings file has, a candidate until this gateway says that it has the worker. Absent when the file has none that can be tried. */
  readonly stay?: JoinAnswer;
  /** why: the token the worker has, at the gateway's own address. */
  readonly move?: JoinAnswer;
  /** why: the worker must start again for the first join that is tried. */
  readonly restarts: boolean;
}

/** why: asked when the present address cannot be tried or did not lead here, `undefined` when the token is not one of this gateway. */
async function movedAnswer(
  { gateway, label, present: { token } }: OwnJoin,
  url: string,
): Promise<JoinAnswer | undefined> {
  if (token === undefined || !(await knowsToken(gateway, url, token))) return undefined;
  return { url: uplinkOf(url), token, label, oldGateway: "same" };
}

/** why: for looks only, whose connections a stop closes. */
function lookingUntil(own: OwnJoin, stopped: AbortSignal): OwnJoin {
  return {
    ...own,
    worker: waitingUntil(own.worker, stopped),
    gateway: waitingUntil(own.gateway, stopped),
  };
}

/** why: asked when both run, because a gateway that was stopped cannot say which tokens are its worker's. */
export async function planOwnJoin(
  own: OwnJoin,
  { left, url }: Pick<RunningGateway, "left" | "url">,
  stopped?: AbortSignal,
): Promise<OwnPlan> {
  const looking = stopped === undefined ? own : lookingUntil(own, stopped);
  const { gateway, label, present, worker } = looking;
  const seen = await askRunning(worker, async (client) => ({
    self: (await client.listWorkers()).workers[0],
    pending: awaitsRestart(await client.getSettings()),
  }));
  if (seen?.self === undefined) throw new Error("The worker does not run");
  const { pending, self } = seen;
  const { tokens } = await askGateway(gateway, (client) => client.listTokens());
  const tiedTo = (worker: string | undefined): readonly string[] =>
    tokens
      .filter(({ role, workerId }) => role === "worker" && workerId === worker)
      .map(({ id }) => id);
  const held = tiedTo(self.id);
  const unused = tiedTo(undefined);
  const { token, url: address } = present;
  if (token === undefined || address === undefined) return { held, unused, restarts: true };
  if (left !== undefined && reaches(address, left)) {
    const move = await movedAnswer(looking, url);
    return { held, unused, oldGateway: "same", restarts: true, ...(move && { move }) };
  }
  const stay: JoinAnswer = { url: address, token, label };
  // why: with no token here the join cannot stay, so a worker in use is asked about first.
  const restarts = held.length === 0 || pending || !isJoinedAs(present, stay);
  return { held, unused, stay, restarts };
}

function ownNotes({ present }: OwnJoin, answer: JoinAnswer): readonly string[] {
  const notes = joinNotes(present, answer);
  if (
    present.url === undefined ||
    answer.oldGateway !== undefined ||
    keepsAddress(present, answer)
  ) {
    return notes;
  }
  return [
    `This worker leaves the gateway at ${shownAddress(present.url)} and joins this machine's gateway at ${answer.url}.`,
    ...notes,
  ];
}

/** why: what a person is told before the first join is tried. */
export function firstNotes(own: OwnJoin, plan: OwnPlan, url: string): readonly string[] {
  const { oldGateway, move, stay } = plan;
  const fresh = {
    url: uplinkOf(url),
    token: "",
    label: own.label,
    ...(oldGateway && { oldGateway }),
  };
  return ownNotes(own, stay ?? move ?? fresh);
}

interface Attempt {
  /** why: what the worker was doing when the person agreed to a restart. */
  readonly busy?: string | undefined;
  readonly stopped?: AbortSignal;
  /** why: told what a join takes away, before it is tried. */
  readonly say: (notes: readonly string[]) => void;
  /** why: told what is waited for when a join takes a while, for a run with nothing else on the screen. */
  readonly onSlow?: (awaited: string) => void;
}

export interface OwnOutcome {
  readonly outcome: JoinOutcome;
  /** why: the join that was tried last. Its token is not for any output. */
  readonly answer: JoinAnswer;
}

/** why: which connection the worker has now, `undefined` for a worker that is gone, is not connected or does not say which one it is. */
async function connectionOf(
  worker: CommandContext,
): Promise<{ readonly id: string; readonly since: number } | undefined> {
  const seen = await askRunning(worker, async (client) => ({
    self: (await client.listWorkers()).workers[0],
    link: (await client.getStatus()).gateway,
  }));
  if (seen?.self === undefined || seen.link?.state !== "connected") return undefined;
  return { id: seen.self.id, since: seen.link.since };
}

type Sighting =
  | { readonly at: "here" | "elsewhere" | "unknown" | "lost" }
  | { readonly at: "missing"; readonly since: number };

/** why: `unknown` is a worker nobody can look for. It is asked again after the gateway, since the gateway's answer is about the connection only when that did not change. `lost` is one whose present connection this gateway had, so it is in no other. */
async function lookForWorker({ gateway, worker }: OwnJoin): Promise<Sighting> {
  const before = await connectionOf(worker);
  const { tokens, workers } = await askGateway(gateway, async (client) => ({
    ...(await client.listWorkers()),
    ...(await client.listTokens()),
  }));
  const after = await connectionOf(worker);
  if (before === undefined || before.id !== after?.id || before.since !== after.since) {
    return { at: "unknown" };
  }
  const { id, since } = before;
  // why: the gateway ties a token to the worker before it takes the connection, so with none there is nothing to wait for.
  if (!tokens.some(({ workerId }) => workerId === id)) return { at: "elsewhere" };
  if (isListed(workers, id)) return { at: "here" };
  const record = workers.find((known) => known.id === id);
  if (record !== undefined && record.lastSeenAt >= since) return { at: "lost" };
  return { at: "missing", since };
}

function cannotTell({ worker }: OwnJoin, last: Sighting["at"]): Error {
  if (last === "lost") {
    return new Error(
      `This machine's gateway had the worker after the worker's connection began, and does not have it now, so setup cannot tell where the worker is connected. Run ${followUp(worker, "daemon restart")}, then simlock setup again`,
    );
  }
  if (last === "missing") {
    return new Error(
      `The worker says that it is connected and this machine's gateway does not list it. Its connection changed, or the machine slept or is slow, so setup cannot tell where it is connected. See ${followUp(worker, "daemon logs")}`,
    );
  }
  return new Error(
    `The worker stopped or lost its connection while setup looked for it at the gateway. See ${followUp(worker, "daemon logs")}`,
  );
}

/** why: one connection that this gateway did not have at any look since `from`. */
interface Missing {
  readonly since: number;
  readonly from: number;
  readonly lastLook: number;
}

/** why: starts again for another connection, and when the time since the last look was no wait. */
function missingAt(now: number, seen: Sighting, before: Missing | undefined): Missing | undefined {
  if (seen.at !== "missing") return undefined;
  const { since } = seen;
  const goesOn =
    before?.since === since && now >= before.lastLook && now - before.lastLook <= LOOK_GAP_MS;
  return { since, from: goesOn ? before.from : now, lastLook: now };
}

/** why: false means that the worker is in another gateway, and its tokens here may then go. So it takes one connection that this gateway did not have for the whole limit; a worker nobody can look for is an error and not a no. */
async function listsWorker(own: OwnJoin, stop: AbortSignal): Promise<boolean> {
  const { clock } = own.gateway.environment;
  let over = false;
  // why: a timer, because a clock that is set back would move a deadline away.
  const limit = clock.setTimer(LIST_LIMIT_MS, () => {
    over = true;
  });
  let missing: Missing | undefined;
  try {
    for (;;) {
      const seen = await lookForWorker(own);
      if (seen.at === "here") return true;
      if (seen.at === "elsewhere" || stop.aborted) return false;
      const now = clock.now();
      missing = missingAt(now, seen, missing);
      if (missing !== undefined && now - missing.from >= MISSING_LIMIT_MS) return false;
      if (over) throw cannotTell(own, seen.at);
      await new Promise<void>((resolve) => clock.setTimer(LIST_EVERY_MS, resolve));
    }
  } finally {
    clock.cancel(limit);
  }
}

/** why: no join counts because of its address or its token: only this gateway's own list of workers says that the worker is in it. */
async function tryJoin(
  own: OwnJoin,
  change: JoinChange,
  answer: JoinAnswer,
  { onSlow, say, ...attempt }: Attempt,
): Promise<OwnOutcome> {
  say(ownNotes(own, answer));
  const { clock } = own.gateway.environment;
  const tellLate = (awaited: string) => clock.setTimer(SLOW_MS, () => onSlow?.(awaited));
  let slow = tellLate(`the worker to connect to ${shownAddress(answer.url)}`);
  try {
    const outcome = await change.join(answer, {
      ...attempt,
      readBusy: (environment) => readBusy({ ...own.worker, environment }),
      isIn: (stop) => {
        clock.cancel(slow);
        slow = tellLate("this machine's gateway to list the worker");
        return listsWorker(lookingUntil(own, stop), stop);
      },
    });
    return { outcome, answer };
  } finally {
    clock.cancel(slow);
  }
}

/** why: before anything is written or revoked: a revoked token ends the connection that uses it. */
async function refuseBusy(worker: CommandContext, { busy }: Attempt): Promise<void> {
  const now = await readBusy(worker);
  if (now !== undefined && now !== busy) throw new ServiceFailedError(busyJoin(now));
}

/** why: while one of these lives the gateway refuses the worker a second, so they cannot wait for the join to end. The settings that a failed join puts back hold none of them. `gone` has the ones that went, also when a later one fails. */
async function revokeHeld(
  gateway: CommandContext,
  held: readonly string[],
  gone: string[],
): Promise<void> {
  for (const id of held) {
    await askGateway(gateway, (client) => client.revokeToken({ id }));
    gone.push(id);
  }
}

async function takeBack(
  gateway: CommandContext,
  id: string,
  gone: readonly string[],
): Promise<void> {
  await revokeMade(gateway, id);
  if (gone.length === 0) return;
  noticeTo(gateway.environment)(
    "The token this worker had on this machine's gateway before was revoked for the join that failed. Setup makes a new one when you run it again.",
  );
}

/** why: every way out but a worker that is connected takes back the token made here, also a signal, because the caller holds signals until this ends. */
async function joinWithNewToken(
  own: OwnJoin,
  change: JoinChange,
  url: string,
  { held, oldGateway, unused }: Pick<OwnPlan, "held" | "unused"> & Pick<JoinAnswer, "oldGateway">,
  attempt: Attempt,
): Promise<OwnOutcome> {
  const { gateway, label, present } = own;
  const made = await createToken(gateway, {
    role: "worker",
    label: label ?? present.label ?? TOKEN_LABEL,
  });
  let joined = false;
  const gone: string[] = [];
  try {
    if (attempt.stopped?.aborted === true) throw new InterruptedError();
    await revokeHeld(gateway, held, gone);
    const answer: JoinAnswer = {
      url: uplinkOf(url),
      token: made.secret,
      label,
      ...(oldGateway && { oldGateway }),
    };
    attempt.say([...ownNotes(own, answer), ...unusedNotes(gateway, answer, unused)]);
    const done = await tryJoin(own, change, answer, attempt);
    joined = done.outcome.joined;
    return done;
  } finally {
    if (!joined) await takeBack(gateway, made.token.id, gone);
  }
}

function unusedNotes(
  gateway: CommandContext,
  { oldGateway }: JoinAnswer,
  unused: readonly string[],
): readonly string[] {
  if (oldGateway !== "unknown" || unused.length === 0) return [];
  return [
    `No worker has used ${unused.join(" or ")} of this gateway yet. If one was made for this worker, take it back with ${followUp(gateway, "token revoke <id>")}.`,
  ];
}

/** why: the settings file may hold the one token this worker can use here, so setup does not revoke it. */
function withWayOut({ gateway }: OwnJoin, held: readonly string[], last: OwnOutcome): OwnOutcome {
  const { outcome } = last;
  if (outcome.joined || outcome.refused !== true) return last;
  const revoke = held.map((id) => followUp(gateway, `token revoke ${id}`)).join(" and ");
  const reason = `${withStop(outcome.reason)} To give this worker another token, run ${revoke}, then simlock setup again`;
  return { ...last, outcome: { ...outcome, reason } };
}

/** why: the join of the settings file first, then its token at the gateway's own address. A new token is made only when the file has none of this gateway. */
export async function joinOwnGateway(
  own: OwnJoin,
  change: JoinChange,
  url: string,
  plan: OwnPlan,
  attempt: Attempt,
): Promise<OwnOutcome> {
  const { held, stay } = plan;
  let { move } = plan;
  let oldGateway: JoinAnswer["oldGateway"] = plan.oldGateway;
  if (stay !== undefined) {
    const first = await tryJoin(own, change, stay, attempt);
    if (first.outcome.joined || first.outcome.met === undefined) return first;
    // why: a token that another gateway takes is that gateway's, and is shown to no other.
    if (first.outcome.met !== "another-gateway") {
      oldGateway = "unknown";
      if (held.length > 0) move = await movedAnswer(own, url);
    }
    if (move !== undefined && keepsAddress(own.present, move)) return withWayOut(own, held, first);
  }
  await refuseBusy(change.waitingUntil(attempt.stopped), attempt);
  if (move === undefined)
    return joinWithNewToken(
      own,
      change,
      url,
      { held, unused: plan.unused, ...(oldGateway && { oldGateway }) },
      attempt,
    );
  return withWayOut(own, held, await tryJoin(own, change, move, attempt));
}
