// why: how `simlock setup` sets up this machine's gateway, asked or by flags: its start, its service, its
// address and the tokens it makes. A worker beside it is touched only in `setup-gateway-join.ts`.
import type { SimlockAdminClient, TokenCreateOutput } from "../admin/index.js";
import {
  ServiceFailedError,
  type SavedDaemon,
  type ServiceDefinition,
} from "../ports/service/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { errorMessage, withoutFinalStop, withStop } from "../shared/error-message/index.js";
import { callRunningDaemon } from "./daemon-call.js";
import {
  holdingSignals,
  installService,
  noticeTo,
  refuseWhileUpdating,
  serviceAccess,
  startDaemon,
  stopRunningDaemon,
  uninstallService,
  untilWaitsEnd,
  type ServiceAccess,
} from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import { InterruptedError } from "./interrupted.js";
import { asOtherRelease } from "./other-release.js";
import type { StepResult } from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const GATEWAY_GUIDE = "https://incubator.callstack.com/simlock/docs/gateway/setup";
const LOST = {
  timeout: "The daemon did not answer in 30 s.",
  closed: "The daemon closed the connection before it answered.",
};

/** why: a machine has two daemons, and a token on the command line or in the environment is for the one a command reaches by itself; the other reads its own admin token. */
export async function contextOf(
  context: CommandContext,
  role: "gateway" | "worker",
): Promise<CommandContext> {
  const { environment } = context;
  if (environment.daemonHome.role === role) {
    return role === "gateway" ? { ...context, daemonFlag: "gateway" } : context;
  }
  if (environment.daemonOf === undefined) throw new Error(`No ${role} can be set up from here`);
  const { adminTokenFromEnv: _other, ...own } = await environment.daemonOf(role);
  return {
    ...context,
    daemonFlag: role === "gateway" ? "gateway" : "local",
    token: undefined,
    // why: how this copy was started is told to the process once, so the environment made here does not know it.
    environment: { ...own, copy: environment.copy, stderr: environment.stderr },
  };
}

export function gatewayAccess({ environment }: CommandContext): ServiceAccess {
  return serviceAccess(environment, "setup --as gateway");
}

/** why: a bounded question to a daemon that runs, `undefined` when none does. One of another release gets the advice for it. */
export async function askRunning<T>(
  context: CommandContext,
  call: (client: SimlockAdminClient) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await callRunningDaemon(context, LOST, call);
  } catch (error: unknown) {
    throw (await asOtherRelease(context, error)) ?? error;
  }
}

/** why: for a question to the gateway this run has just started. */
export async function askGateway<T>(
  gateway: CommandContext,
  call: (client: SimlockAdminClient) => Promise<T>,
): Promise<T> {
  const answer = await askRunning(gateway, call);
  if (answer === undefined) {
    throw new Error(`The gateway does not run any more. See ${followUp(gateway, "daemon logs")}`);
  }
  return answer;
}

export interface GatewayAddress {
  /** why: where the gateway answers now, with no slash at its end. */
  readonly url: string;
  /** why: where it will after a restart, which differs when its settings were changed since it started. */
  readonly next: string;
  /** why: the host it will listen on, which an address for a browser does not say of `0.0.0.0`. */
  readonly nextHost: string | undefined;
  /** why: the host it listens on now. */
  readonly host: string | undefined;
}

/** why: `before` is what the caller did to the gateway, for a look that a stop ends. */
export function lookAtGateway(
  gateway: CommandContext,
  before = "",
): Promise<GatewayAddress | undefined> {
  return untilWaitsEnd(
    gateway.environment,
    () => `${before}The gateway had not answered when the wait for it ended.`,
    () => askAddress(gateway),
  );
}

async function askAddress(gateway: CommandContext): Promise<GatewayAddress | undefined> {
  const plain = (url: string): string => url.replace(/\/+$/, "");
  return askRunning(gateway, async (client) => {
    const { consoleUrl } = (await client.getStatus()).daemon;
    if (consoleUrl === undefined) throw new Error("The gateway does not say where it answers");
    const { consoleUrl: next, rows } = await client.getSettings();
    const { running, saved } = rows.find(({ key }) => key === "http.host") ?? {};
    return {
      url: plain(consoleUrl),
      next: plain(next ?? consoleUrl),
      nextHost: typeof saved === "string" ? saved : undefined,
      host: typeof running === "string" ? running : undefined,
    };
  });
}

export function uplinkOf(url: string): string {
  return url.replace(/^http/, "ws");
}

/** why: `fetch` says only that it failed, and its cause says why. */
function whyNoAnswer(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return withoutFinalStop(errorMessage(cause instanceof Error ? cause : error));
}

/** why: `undefined` when a Simlock answers there. The check needs no token, and sends none. */
async function healthProblem(
  { environment }: CommandContext,
  url: string,
): Promise<string | undefined> {
  try {
    const { body, status } = await environment.httpJson.get(`${url}/v1/healthz`);
    const healthy = (body as { readonly ok?: unknown } | null | undefined)?.ok === true;
    if (status === 200 && healthy) return undefined;
    return `it answered HTTP ${String(status)}, and not as Simlock does`;
  } catch (error: unknown) {
    return whyNoAnswer(error);
  }
}

export interface RunningGateway {
  readonly url: string;
  /** why: the address this run took the gateway away from, where no worker finds it any more. */
  readonly left: string | undefined;
  readonly result: StepResult;
}

/** why: `URL` leaves out the port that http has by itself. */
function portOf(url: string): number {
  const { port } = new URL(url);
  return port === "" ? 80 : Number(port);
}

/** why: one address in one spelling, `undefined` for a name, and for an address that takes in others: every interface, or IPv4 written as IPv6. */
function oneAddress(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  const text = `http://${host.includes(":") ? `[${host.replace(/^\[|\]$/g, "")}]` : host}`;
  if (!URL.canParse(text)) return undefined;
  const { hostname } = new URL(text);
  if (hostname === "0.0.0.0" || hostname === "[::]" || hostname.startsWith("[::ffff:")) {
    return undefined;
  }
  return /^(?:\[.*\]|[\d.]+)$/.test(hostname) ? hostname : undefined;
}

/** why: a try of an address that the gateway itself holds would only meet the gateway. On the port it has now, just two addresses that are surely different rule that out. */
function mayHoldNext({ host, next, nextHost, url }: GatewayAddress): boolean {
  if (portOf(next) !== portOf(url)) return false;
  const [now, then] = [oneAddress(host), oneAddress(nextHost)];
  return now === undefined || then === undefined || now === then;
}

/** why: the host is wrong then, and no other port helps: this machine does not have the address, or nobody knows the name. */
function isNoAddressHere(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "EADDRNOTAVAIL" || code === "ENOTFOUND";
}

/** why: a restart that cannot end well must not take down a gateway that works, so its next address is opened once before the stop, as the gateway will. */
async function refuseTakenPort(
  { environment }: CommandContext,
  address: GatewayAddress,
): Promise<void> {
  const { next, nextHost, url } = address;
  const port = portOf(next);
  if (nextHost === undefined || port === 0 || mayHoldNext(address)) return;
  let why = "Another program holds";
  let advice = "Free the port, or set another: simlock --gateway config set http.port <port>";
  try {
    const listener = await environment.tcpListeners.listen(port, nextHost);
    if (listener !== undefined) return await listener.close();
  } catch (error: unknown) {
    why = `This machine cannot open (${withoutFinalStop(errorMessage(error))})`;
    if (isNoAddressHere(error)) {
      advice = "Set a host this machine has: simlock --gateway config set http.host <address>";
    }
  }
  throw new ServiceFailedError(
    `${why} port ${String(port)} on ${nextHost}, which the gateway's settings name now, so the gateway was not restarted and still answers at ${url}. ${advice}`,
  );
}

/** why: a gateway this run stopped and could not start again is said to be down, with the way back. */
async function startAgain(
  gateway: CommandContext,
  before: GatewayAddress | undefined,
): Promise<void> {
  try {
    await startDaemon(gateway, () =>
      before === undefined ? "" : `The gateway that answered at ${before.url} was stopped. `,
    );
  } catch (error: unknown) {
    if (error instanceof InterruptedError) throw error;
    const other = await asOtherRelease(gateway, error);
    if (before === undefined || other !== undefined) throw other ?? error;
    throw new ServiceFailedError(
      `The gateway that answered at ${before.url} was stopped, and did not start again: ${withoutFinalStop(errorMessage(error))}. When that is put right, run ${followUp(gateway, "daemon start")}`,
      { cause: error },
    );
  }
}

async function startNow(
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  isRunning: boolean,
): Promise<void> {
  const { environment, token } = gateway;
  await holdingSignals(environment, async ({ waits }) => {
    if (isRunning) await stopRunningDaemon(waits(), token, { onWait: noticeTo(environment) });
    await startAgain({ ...gateway, environment: waits() }, before);
  });
  // why: the change was made, and after a Ctrl-C that came as a key nothing more is asked.
  if (environment.waitsEnd?.aborted === true) throw new InterruptedError({ changed: true });
}

/** why: `restarted` says that a change of the service has stopped and started it already. `before` is what ran when setup began. With `settle` a gateway whose address will change at its next start starts again first, because a worker that joins keeps the address it joined at. */
export async function runGateway(
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  { restarted = false, settle }: { readonly settle: boolean; readonly restarted?: boolean },
): Promise<RunningGateway> {
  const present = await lookAtGateway(gateway);
  const moves = settle && present !== undefined && present.url !== present.next;
  if (moves) await refuseTakenPort(gateway, present);
  const starts = present === undefined || moves;
  if (starts) await startNow(gateway, before, moves);
  const did = starts ? `The gateway was ${moves ? "restarted" : "started"}. ` : "";
  const now = await lookAtGateway(gateway, did);
  if (now === undefined) {
    throw new Error(`The gateway did not stay up. See ${followUp(gateway, "daemon logs")}`);
  }
  const problem = await healthProblem(gateway, now.url);
  if (problem !== undefined) {
    throw new Error(`The gateway runs, but does not answer at ${now.url}: ${problem}`);
  }
  const stopped = before !== undefined && (starts || restarted);
  return {
    url: now.url,
    left: before === undefined || before.url === now.url ? undefined : before.url,
    result: {
      outcome: before === undefined || stopped ? "done" : "unchanged",
      reason: whereItAnswers(before, now, stopped),
    },
  };
}

function whereItAnswers(
  before: GatewayAddress | undefined,
  now: GatewayAddress,
  stopped: boolean,
): string {
  const moved = before !== undefined && before.url !== now.url;
  const restart = moved
    ? `It was restarted to use its new address, and no longer answers at ${before.url}`
    : "It was restarted";
  return [
    `It answers at ${now.url}`,
    ...(moved || stopped ? [restart] : []),
    ...(now.url === now.next ? [] : [`From its next start it answers at ${now.next}`]),
  ].join(". ");
}

export function publicUrlProblem(text: string): string | undefined {
  const wanted = "takes an https:// address, such as https://gateway.example.com";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return wanted;
  }
  if (url.protocol !== "https:") return wanted;
  if (url.username !== "" || url.password !== "") {
    return "takes an address with no user name or password in it";
  }
  return url.search === "" && url.hash === ""
    ? undefined
    : "takes an address with nothing after its path";
}

export function plainPublicUrl(text: string): string {
  return new URL(text).href.replace(/\/+$/, "");
}

/** why: only the way from this machine can be tried here. The gateway stays as it is whatever comes back. */
export async function checkPublicUrl(gateway: CommandContext, url: string): Promise<StepResult> {
  const problem = await healthProblem(gateway, url);
  return problem === undefined
    ? { outcome: "done", reason: `${url} answers` }
    : {
        outcome: "failed",
        reason: `${url} did not answer: ${problem}. The gateway runs, and this address needs an HTTPS proxy in front of it`,
      };
}

export function proxyExample(publicUrl: string, gatewayUrl: string): readonly string[] {
  const { host, pathname } = new URL(publicUrl);
  const proxy = [
    `reverse_proxy ${new URL(gatewayUrl).host} {`,
    // why: lease progress, events and the live screen are streams, which a buffer would hold back.
    "  flush_interval -1",
    "}",
  ];
  const inner =
    pathname === "/"
      ? proxy
      : [`handle_path ${pathname}/* {`, ...proxy.map((line) => `  ${line}`), "}"];
  return [
    "An example for the Caddy proxy, which gets the certificate by itself:",
    `  ${host} {`,
    ...inner.map((line) => `    ${line}`),
    "  }",
    `What another proxy must do: ${GATEWAY_GUIDE}`,
  ];
}

export type GatewayStart = "login" | "never";

export interface GatewayPlan {
  readonly start: GatewayStart;
  /** why: false when the service is there but starts nothing, so the same answer still has something to do. */
  readonly sound: boolean;
  /** why: why a start at login cannot be set up now: nobody is logged in at the screen. */
  readonly refused: string | undefined;
  readonly definition: ServiceDefinition;
}

/** why: only `daemon install` moves a service to another Node (ADR 0138 §2), but one whose Node is gone has nothing to keep. */
function toWrite(fresh: ServiceDefinition, saved: SavedDaemon | undefined): ServiceDefinition {
  if (saved === undefined) return fresh;
  const { args, command, environment } = saved;
  const { SIMLOCK_HOME = "" } = fresh.environment;
  return { ...fresh, command, args, environment: { ...environment, SIMLOCK_HOME } };
}

export async function readGatewayPlan(gateway: CommandContext): Promise<GatewayPlan> {
  const { definition, manager } = gatewayAccess(gateway);
  const fresh = await definition();
  const { state } = await manager.state(fresh);
  const { refused } = (await manager.startChoices(fresh)).atLogin;
  const saved = state === "broken" ? undefined : await manager.saved(fresh);
  return {
    start: state === "not-installed" ? "never" : "login",
    // why: a service that is not loaded because nobody is at the screen has nothing wrong with it.
    sound:
      state === "not-installed" ||
      state === "installed" ||
      (state === "not-loaded" && refused !== undefined),
    refused,
    definition: toWrite(fresh, saved),
  };
}

export async function changeGatewayStart(
  gateway: CommandContext,
  { definition }: GatewayPlan,
  start: GatewayStart,
  onStopped?: () => void,
): Promise<void> {
  const { manager } = gatewayAccess(gateway);
  const running = await lookAtGateway(gateway);
  if (running !== undefined) await refuseTakenPort(gateway, running);
  let without: unknown;
  // why: no agent starts a gateway, so one that ran keeps running without its service, or keeps the service.
  const after = async (now: CommandContext): Promise<void> => {
    await startDaemon(now).catch((error: unknown) => {
      if (error instanceof InterruptedError) throw error;
      without = new ServiceFailedError(
        `The gateway did not start without its login service: ${withoutFinalStop(errorMessage(error))}`,
        { cause: error },
      );
      throw without;
    });
  };
  try {
    await manager.prepare(definition, start === "never" ? "uninstall" : "install");
    if (start === "login") await installService(gateway, { manager, definition, onStopped });
    else {
      const check = refuseWhileUpdating;
      await uninstallService(gateway, {
        manager,
        definition,
        check,
        onStopped,
        ...(running === undefined ? {} : { after }),
      });
    }
  } catch (error: unknown) {
    const other = await asOtherRelease(gateway, error);
    if (other !== undefined) throw other;
    // why: this very error comes back only when the service is there again and its gateway answers; anything less has words of its own.
    if (without !== undefined && error === without) {
      throw new ServiceFailedError(
        `${errorMessage(error)}. The service is back, and the gateway runs with it again`,
        { cause: error },
      );
    }
    if (error instanceof ServiceFailedError || error instanceof InterruptedError) throw error;
    throw new ServiceFailedError(errorMessage(error), { cause: error });
  }
}

export type NewToken = TokenCreateOutput;

export interface AskedToken {
  readonly role: "operator" | "worker";
  readonly label: string;
}

/** why: a gateway whose answer was lost may have made the token, and nobody holds its secret or knows its id. */
export async function createToken(
  gateway: CommandContext,
  { label, role }: AskedToken,
): Promise<NewToken> {
  let sent = false;
  try {
    return await askGateway(gateway, (client) => {
      sent = true;
      return client.createToken({ role, label });
    });
  } catch (error: unknown) {
    if (!sent || !isSimlockError(error) || error.code !== "DAEMON_CONNECTION_LOST") throw error;
    throw new Error(
      `${withStop(error.message)} The token ${label} may have been made all the same. Look for it with ${followUp(gateway, "token list")}, and take it back with ${followUp(gateway, "token revoke <id>")}`,
      { cause: error },
    );
  }
}

/** why: a token nobody was shown the secret of is of no use, and must not stay valid. */
export async function revokeMade(gateway: CommandContext, id: string): Promise<void> {
  try {
    await askGateway(gateway, (client) => client.revokeToken({ id }));
  } catch {
    noticeTo(gateway.environment)(
      `The token ${id} that setup made is still valid. Run ${followUp(gateway, `token revoke ${id}`)}`,
    );
  }
}

/** why: the answer of a new token is the one time its secret is known, so a signal waits until all are made, and then takes back the ones that will not be shown. */
export async function makeTokens(
  gateway: CommandContext,
  asked: readonly AskedToken[],
): Promise<readonly (NewToken | { readonly error: unknown })[]> {
  const answers: (NewToken | { readonly error: unknown })[] = [];
  try {
    await holdingSignals(gateway.environment, async () => {
      for (const token of asked) {
        answers.push(await createToken(gateway, token).catch((error: unknown) => ({ error })));
      }
    });
  } catch (error: unknown) {
    // why: a second signal must not end the command between two of these. The first one is the answer.
    await holdingSignals(gateway.environment, async () => {
      for (const answer of answers) {
        if ("token" in answer) await revokeMade(gateway, answer.token.id);
      }
    }).catch(() => undefined);
    throw error;
  }
  return answers;
}
