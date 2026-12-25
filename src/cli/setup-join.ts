// why: how `simlock setup` joins a worker to a gateway, asked or by flags. The new settings and
// the old ones are written, tried and put back here and nowhere else, so no way out of a join
// that did not work leaves the worker between two gateways.
import type { SimlockAdminClient, StatusGetOutput } from "../admin/index.js";
import type { ConfigChange } from "../core/config/index.js";
import { ServiceFailedError } from "../ports/service/index.js";
import { errorMessage, withoutFinalStop, withStop } from "../shared/error-message/index.js";
import { isLoopbackHost } from "../shared/loopback-host/index.js";
import { changeConfig } from "./config-write.js";
import { connectDaemonClient } from "./connect.js";
import {
  answeredSoon,
  askDaemon,
  HELD_SIGNALS,
  type Held,
  holdingSignals,
  noticeTo,
  startDaemon,
  stopRunningDaemon,
  waitingUntil,
} from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import { InterruptedError } from "./interrupted.js";
import { asOtherRelease, OtherReleaseError, restartByHand } from "./other-release.js";
import type { CommandContext } from "./tree.js";
import type { CliEnvironment } from "./types.js";

const JOIN_LIMIT_MS = 60_000;
/** why: the old gateway answers a worker that comes back at once, and one that is down must not hold the command up. */
const REJOIN_LIMIT_MS = 10_000;
const LOOK_EVERY_MS = 200;
/** why: one start, and one for each daemon another command had launched before the settings were written. */
const START_ROUNDS = 3;
const JOIN_KEYS: ReadonlySet<string> = new Set([
  "gateway.url",
  "gateway.token",
  "gateway.label",
  "gateway.headers",
  "gateway.localLeases",
  "http.enabled",
]);

type GatewayStatus = NonNullable<StatusGetOutput["gateway"]>;
type Plain = Readonly<Record<string, unknown>>;

export interface JoinAnswer {
  readonly url: string;
  readonly token: string;
  readonly label?: string | undefined;
  /** why: whether the join in the settings file was of this gateway too, at another address. Absent for another gateway, and `unknown` when nothing tells. */
  readonly oldGateway?: "same" | "unknown";
}

/** why: what `config.json` itself holds, since a daemon's answer masks the token and the headers. */
export interface PresentJoin {
  /** why: absent when the file has no such key, and a restore then takes the key away. */
  readonly gateway: { readonly value: unknown } | undefined;
  readonly url: string | undefined;
  readonly token: string | undefined;
  readonly label: string | undefined;
  readonly localLeases: unknown;
  /** why: `undefined` when the file does not say. */
  readonly http: unknown;
}

export function isOnThisMachine(address: string | undefined): boolean {
  return (
    address !== undefined && URL.canParse(address) && isLoopbackHost(new URL(address).hostname)
  );
}

/** why: `localLeases` is about this machine and its gateway. A header can hold a secret of the proxy in front of an address, so it goes with the address, and only from one loopback port to another is there no proxy to think of. */
function outdatedKeys(
  present: PresentJoin,
  answer: JoinAnswer,
): readonly ("headers" | "localLeases")[] {
  if (keepsAddress(present, answer)) return [];
  if (answer.oldGateway === undefined) return ["headers", "localLeases"];
  // why: to open a machine that is kept for the fleet unasked is the worse mistake, so `localLeases` gets the doubt.
  if (answer.oldGateway === "unknown") return ["headers"];
  return isOnThisMachine(present.url) && isOnThisMachine(answer.url) ? [] : ["headers"];
}

export type JoinOutcome =
  | { readonly joined: true; readonly changed: boolean }
  | {
      readonly joined: false;
      readonly reason: string;
      /** why: the gateway itself turned the token down, so another one may work. */
      readonly refused?: true;
      /** why: what the worker met at the address, so another address may do better. Absent when the join failed for another reason. */
      readonly met?: GatewayStatus["state"] | "another-gateway";
    };

/** why: the old settings, or the worker that uses them, are not back, which matters more than why the join failed. */
export class NotRestoredError extends ServiceFailedError {}

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export async function readJoin({ environment }: CommandContext): Promise<PresentJoin> {
  const { applyConfigChange } = await import("../core/config/index.js");
  // why: a file with old setting names is read as the daemon reads it, and written back that way.
  const { file } = applyConfigChange(
    await environment.readConfigFile(),
    { set: {}, unset: [] },
    await environment.configMigrationEntries(),
  );
  const gateway = isPlain(file.gateway) ? file.gateway : {};
  return {
    gateway: Object.hasOwn(file, "gateway") ? { value: file.gateway } : undefined,
    url: textOf(gateway.url),
    token: textOf(gateway.token),
    label: textOf(gateway.label),
    localLeases: gateway.localLeases,
    http: isPlain(file.http) ? file.http.enabled : undefined,
  };
}

export function addressProblem(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "takes a ws:// or wss:// address, such as wss://gateway.example.com";
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    return "takes a ws:// or wss:// address, such as wss://gateway.example.com";
  }
  // why: the address is printed and logged.
  return url.username === "" && url.password === ""
    ? undefined
    : "takes an address with no user name or password in it";
}

/** why: an address written by hand may hold a password, which is never printed. */
export function shownAddress(text: string): string {
  try {
    const url = new URL(text);
    if (url.username === "" && url.password === "") return text;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return text;
  }
}

function sameAddress(first: string | undefined, second: string): boolean {
  if (first === undefined) return false;
  const plain = (text: string): string => {
    try {
      return new URL(text).href.replace(/\/+$/, "");
    } catch {
      return text;
    }
  };
  return plain(first) === plain(second);
}

export function keepsAddress({ url }: PresentJoin, answer: Pick<JoinAnswer, "url">): boolean {
  return sameAddress(url, answer.url);
}

export function isJoinedAs(present: PresentJoin, answer: JoinAnswer): boolean {
  return (
    keepsAddress(present, answer) &&
    present.token === answer.token &&
    (answer.label === undefined || answer.label === present.label)
  );
}

function newSettings(present: PresentJoin, answer: JoinAnswer): ConfigChange {
  const kept = isPlain(present.gateway?.value) ? { ...present.gateway.value } : {};
  for (const key of outdatedKeys(present, answer)) delete kept[key];
  const { label, token, url } = answer;
  return {
    set: {
      gateway: { ...kept, url, token, ...(label === undefined ? {} : { label }) },
      // why: with no value of its own the setting is off on a joined worker, and on again without a gateway.
      ...(present.http === true ? { "http.enabled": false } : {}),
    },
    unset: [],
  };
}

function oldSettings({ gateway, http }: PresentJoin): ConfigChange {
  return {
    set: {
      ...(gateway === undefined ? {} : { gateway: gateway.value }),
      ...(http === true ? { "http.enabled": true } : {}),
    },
    unset: gateway === undefined ? ["gateway"] : [],
  };
}

const HEADERS_GO =
  "gateway.headers is dropped, because it can hold a secret for the proxy at the old address.";

function unknownNotes(
  { url = "" }: PresentJoin,
  answer: JoinAnswer,
  dropsHeaders: boolean,
  localLeases: unknown,
): readonly string[] {
  return [
    `This worker was joined at ${shownAddress(url)}, and joins this machine's gateway at ${answer.url} now. Setup cannot tell whether that was this gateway or another one, because this gateway has no record of that join.`,
    ...(dropsHeaders ? [HEADERS_GO] : []),
    ...(localLeases === "deny"
      ? [
          'gateway.localLeases stays "deny", so agents on this machine still lease through the gateway. To change that, run simlock --local config set gateway.localLeases allow, then simlock --local daemon restart.',
        ]
      : []),
  ];
}

/** why: what a join takes away without being asked to, said before it does. */
export function joinNotes(present: PresentJoin, answer: JoinAnswer): readonly string[] {
  if (isJoinedAs(present, answer)) return [];
  const old = isPlain(present.gateway?.value) ? present.gateway.value : {};
  const dropped = outdatedKeys(present, answer).filter((key) => old[key] !== undefined);
  const { oldGateway } = answer;
  const moved = oldGateway === "same" && !keepsAddress(present, answer);
  const unknown = oldGateway === "unknown" && !keepsAddress(present, answer);
  return [
    ...(unknown ? unknownNotes(present, answer, dropped.length > 0, old.localLeases) : []),
    ...(moved
      ? [
          `This machine's gateway is joined at ${answer.url} now, and no longer at ${shownAddress(present.url ?? "")}. ${dropped.length === 0 ? "" : `${HEADERS_GO} `}Your other gateway settings stay.`,
        ]
      : []),
    ...(present.url === undefined && present.http !== false
      ? ["A joined worker serves no HTTP and no console of its own: use the gateway's."]
      : []),
    ...(oldGateway !== undefined || dropped.length === 0
      ? []
      : [
          `This is another gateway, so ${dropped.map((key) => `gateway.${key}`).join(" and ")} of the old one ${dropped.length === 1 ? "is" : "are"} dropped.`,
        ]),
  ];
}

/** why: the worker runs, and its settings file names another join than the one it runs on. */
export function awaitsRestart({
  rows,
}: Awaited<ReturnType<SimlockAdminClient["getSettings"]>>): boolean {
  return rows.some(({ key, pending }) => pending && JOIN_KEYS.has(key));
}

type Look = GatewayStatus | OtherReleaseError | "old-settings" | "says-nothing";

function isRefused(seen: Look | undefined): boolean {
  return typeof seen === "object" && "state" in seen && seen.state === "refused";
}

/** why: one connection is one daemon. A daemon another command launched before the settings were written still runs on the old ones, and its `connected` is about the old gateway, so each daemon is asked what it runs on before it is believed. */
class WorkerWatch {
  #client: SimlockAdminClient | undefined;
  #known = false;

  constructor(
    private readonly context: CommandContext,
    private readonly ended: AbortSignal,
  ) {}

  /** why: `undefined` while no worker answers. */
  async look(): Promise<Look | undefined> {
    try {
      const { environment, token } = this.context;
      const quiet = { ...environment, stderr: { write: () => undefined } };
      const client = (this.#client ??= await connectDaemonClient(quiet, token, {
        launch: false,
        signal: this.ended,
      }));
      if (!this.#known) {
        if (awaitsRestart(await client.getSettings())) return "old-settings";
        this.#known = true;
      }
      return (await client.getStatus()).gateway ?? "says-nothing";
    } catch (error: unknown) {
      this.close();
      if (await isGone(this.context, error)) return undefined;
      const other = await asOtherRelease(this.context, error);
      if (other !== undefined) return other;
      throw error;
    }
  }

  /** why: a stopping daemon waits for its connections, and a silent one never answers the close. */
  close(): void {
    void this.#client?.close().catch(() => undefined);
    this.#client = undefined;
    this.#known = false;
  }
}

async function isGone({ environment }: CommandContext, error: unknown): Promise<boolean> {
  if (await environment.isDaemonAbsent(error)) return true;
  const { isSimlockError } = await import("../contract/errors/index.js");
  return (
    isSimlockError(error) &&
    (error.code === "DAEMON_CONNECTION_LOST" || error.code === "DAEMON_STOPPING")
  );
}

const SETTLED: ReadonlySet<GatewayStatus["state"]> = new Set([
  "connected",
  "refused",
  "incompatible",
]);

function endsWait(seen: Look): boolean {
  if (typeof seen === "string" || seen instanceof OtherReleaseError) return true;
  return SETTLED.has(seen.state);
}

/** why: ends at once for an answer that waiting does not change, and otherwise with the last look at the limit. A stop ends it too. */
async function waitForGateway(
  context: CommandContext,
  limitMs: number,
  stopped: AbortSignal,
): Promise<Look | undefined> {
  const { clock } = context.environment;
  const over = new AbortController();
  const limit = clock.setTimer(limitMs, () => over.abort());
  const ended = AbortSignal.any([stopped, over.signal]);
  const end = new Promise<"ended">((resolve) => {
    if (ended.aborted) resolve("ended");
    ended.addEventListener("abort", () => resolve("ended"), { once: true });
  });
  const watch = new WorkerWatch(context, ended);
  let last: Look | undefined;
  try {
    for (;;) {
      const seen = await Promise.race([watch.look(), end]);
      if (seen === "ended") return last;
      last = seen ?? last;
      if (seen !== undefined && endsWait(seen)) return seen;
      let pause: ReturnType<typeof clock.setTimer> | undefined;
      const next = new Promise<void>((resolve) => {
        pause = clock.setTimer(LOOK_EVERY_MS, resolve);
      });
      await Promise.race([next, end]);
      if (pause !== undefined) clock.cancel(pause);
    }
  } finally {
    clock.cancel(limit);
    watch.close();
  }
}

function isConnected(seen: Look | undefined): boolean {
  return typeof seen === "object" && "state" in seen && seen.state === "connected";
}

async function whyNot(context: CommandContext, seen: Look | undefined): Promise<string> {
  const seconds = String(JOIN_LIMIT_MS / 1000);
  const logs = `See ${followUp(context, "daemon logs")}`;
  if (seen === undefined) return `The worker did not answer within ${seconds} s. ${logs}`;
  if (seen instanceof OtherReleaseError) return seen.message;
  if (seen === "old-settings") {
    return "Another command kept starting the worker with its old settings. Run setup again";
  }
  if (seen === "says-nothing") {
    return `The worker that runs is another release of Simlock and does not say whether it joined. ${await restartByHand(context)}`;
  }
  const { reason, state } = seen;
  if (state === "connecting") {
    return `The gateway accepted the connection and did not finish the handshake within ${seconds} s. ${logs}`;
  }
  const told = `${state}: ${withoutFinalStop(reason ?? "the worker gave no reason")}`;
  return state === "unreachable" ? `${told}. The worker tried for ${seconds} s` : told;
}

/** why: ADR 0099 §1: when the daemon does not answer, whether it wrote is not known, and the restore makes sure. */
const LOST = {
  timeout: "The worker did not answer in 30 s when its gateway settings were written.",
  closed: "The worker closed the connection when its gateway settings were written.",
};

const ANOTHER_GATEWAY: JoinOutcome = {
  joined: false,
  reason:
    "The worker is connected, but to another gateway: this machine's gateway does not have it",
  met: "another-gateway",
};

function goOn(stop: AbortSignal): void {
  if (stop.aborted) throw new InterruptedError();
}

interface JoinAttempt {
  /** why: what the worker was doing when the person agreed to a restart; anything else is asked about again. */
  readonly busy?: string | undefined;
  /** why: the environment's waits end when the join is stopped. */
  readonly readBusy: (environment: CliEnvironment) => Promise<string | undefined>;
  readonly stopped?: AbortSignal;
  /** why: whether the gateway meant is the one the worker is connected to, asked before the join counts. */
  readonly isIn?: (stop: AbortSignal) => Promise<boolean>;
}

/** why: one join from its first write to its end. Until it is connected or the person keeps it, leaving `joining` puts the old settings back. */
export class JoinChange {
  /** why: whether the file may hold other settings than before. */
  written = false;
  #restarted = false;
  /** why: whether the worker was stopped here and has not said since that it runs. */
  #down = false;
  #settled = false;

  constructor(
    private readonly context: CommandContext,
    private readonly present: PresentJoin,
    private readonly signalled: AbortSignal,
    private readonly held: Held,
  ) {}

  async join(answer: JoinAnswer, attempt: JoinAttempt): Promise<JoinOutcome> {
    const stop = this.#stopOf(attempt.stopped);
    stop.addEventListener("abort", this.held.stop, { once: true });
    try {
      return await this.#try(answer, attempt, stop);
    } catch (error: unknown) {
      if (stop.aborted) throw this.#stoppedBy(error);
      const known = (await asOtherRelease(this.context, error)) ?? error;
      const reason = withoutFinalStop(errorMessage(known));
      return { joined: false, reason: withoutToken(reason, answer) };
    } finally {
      stop.removeEventListener("abort", this.held.stop);
    }
  }

  /** why: with no settings to put back nothing starts the worker after this, so what became of it is said here. */
  #stoppedBy(error: unknown): InterruptedError {
    if (error instanceof InterruptedError) return error;
    if (!this.#down) return new InterruptedError();
    const why = `The worker was stopped to restart it, and did not start again: ${errorMessage(error)}`;
    return new InterruptedError({ cause: new Error(why) });
  }

  async #try(answer: JoinAnswer, attempt: JoinAttempt, stop: AbortSignal): Promise<JoinOutcome> {
    const same = !this.changes(answer);
    if (!same) await this.#write(answer);
    const seen = await this.#lookOnNew(
      same ? await this.#wait(stop) : "old-settings",
      attempt,
      stop,
    );
    if (!isConnected(seen)) return this.#missed(answer, seen);
    const { isIn } = attempt;
    const here = isIn === undefined || (await isIn(stop));
    goOn(stop);
    if (!here) return ANOTHER_GATEWAY;
    this.#settled = true;
    return { joined: true, changed: !same };
  }

  /** why: a worker on the old settings starts again, unless it is in use. */
  async #lookOnNew(
    first: Look | undefined,
    { busy, readBusy }: JoinAttempt,
    stop: AbortSignal,
  ): Promise<Look | undefined> {
    let seen = first;
    for (let round = 0; seen === "old-settings" && round < START_ROUNDS; round += 1) {
      const now = await readBusy({ ...this.context.environment, waitsEnd: stop });
      if (now !== undefined && now !== busy) throw new ServiceFailedError(busyJoin(now));
      await this.#restart(stop);
      seen = await this.#wait(stop);
    }
    return seen;
  }

  async #missed(answer: JoinAnswer, seen: Look | undefined): Promise<JoinOutcome> {
    const reason = withoutToken(await whyNot(this.context, seen), answer);
    return {
      joined: false,
      reason,
      ...(isRefused(seen) ? { refused: true } : {}),
      ...(typeof seen === "object" && "state" in seen ? { met: seen.state } : {}),
    };
  }

  async #wait(stop: AbortSignal): Promise<Look | undefined> {
    const seen = await waitForGateway(this.context, JOIN_LIMIT_MS, stop);
    goOn(stop);
    return seen;
  }

  async #write(answer: JoinAnswer): Promise<void> {
    const before = this.written;
    this.written = true;
    try {
      await changeConfig(this.context, newSettings(this.present, answer), LOST);
    } catch (error: unknown) {
      const { isSimlockError } = await import("../contract/errors/index.js");
      const unknown = isSimlockError(error) && error.code === "DAEMON_CONNECTION_LOST";
      // why: a daemon that went silent may still write, so only its end makes the file certain.
      if (unknown) this.#restarted = true;
      else this.written = before;
      throw error;
    }
  }

  async #restart(stop: AbortSignal): Promise<void> {
    const { environment, token } = this.context;
    goOn(stop);
    this.#restarted = true;
    this.#down = await stopRunningDaemon(this.held.waits(), token, {
      onWait: noticeTo(environment),
    });
    // why: a worker stopped here starts again also after a stop, unless putting the old settings back starts it.
    if (this.undoes || !this.#down) goOn(stop);
    await startDaemon({ ...this.context, environment: this.held.waits() }, () =>
      this.#down ? "The worker was stopped to restart it. " : "",
    );
    this.#down = false;
  }

  /** why: for a look of the caller between two joins. The signals are held here, so it ends for them too. */
  waitingUntil(stopped: AbortSignal | undefined): CommandContext {
    return waitingUntil(this.context, this.#stopOf(stopped));
  }

  #stopOf(stopped: AbortSignal | undefined): AbortSignal {
    return AbortSignal.any([this.signalled, stopped ?? this.signalled]);
  }

  /** why: a worker that has these settings already is only waited for, never restarted. */
  changes(answer: JoinAnswer): boolean {
    return this.written || !isJoinedAs(this.present, answer);
  }

  /** why: the person takes the new settings as they are; the worker goes on trying by itself. */
  keep(): void {
    this.#settled = true;
  }

  get undoes(): boolean {
    return this.written && !this.#settled;
  }

  async putBack(hurry: boolean, stopped: AbortSignal | undefined): Promise<void> {
    const stop = this.#stopOf(stopped);
    stop.addEventListener("abort", this.held.stop, { once: true });
    const failure = await this.#writeBack();
    // why: the running worker never saw the new settings.
    if (failure === undefined && !this.#restarted) return;
    try {
      await this.#startAsBefore();
    } catch (error: unknown) {
      throw new NotRestoredError(await this.#remains(error), { cause: error });
    }
    if (this.present.url === undefined || hurry) return;
    // why: what a script runs next finds the worker with its old gateway again.
    await waitForGateway(this.context, REJOIN_LIMIT_MS, stop).catch(() => undefined);
  }

  async #startAsBefore(): Promise<void> {
    const { environment, token } = this.context;
    for (let round = 0; round < START_ROUNDS; round += 1) {
      await stopRunningDaemon(this.held.waits(), token, { onWait: noticeTo(environment) });
      // why: a daemon that did not answer may have written until it ended.
      const failure = await this.#writeBack();
      if (failure !== undefined) throw failure.error;
      await startDaemon({ ...this.context, environment: this.held.waits() });
      const over = new AbortController();
      const watch = new WorkerWatch(this.context, over.signal);
      const seen = await answeredSoon(environment, watch.look(), REJOIN_LIMIT_MS);
      // why: a connection that is still being made keeps the process, and only the signal ends it.
      over.abort();
      watch.close();
      if (seen !== "old-settings") return;
    }
    throw new Error("another command kept starting the worker with the new settings");
  }

  async #writeBack(): Promise<{ readonly error: unknown } | undefined> {
    try {
      if (!(await this.#isAsBefore())) {
        await changeConfig(this.context, oldSettings(this.present), LOST);
      }
      return undefined;
    } catch (error: unknown) {
      return { error };
    }
  }

  async #isAsBefore(): Promise<boolean> {
    const now = await readJoin(this.context);
    return (
      JSON.stringify(now.gateway) === JSON.stringify(this.present.gateway) &&
      (this.present.http !== true || now.http === true)
    );
  }

  async #remains(error: unknown): Promise<string> {
    const back = await this.#isAsBefore().catch(() => false);
    const other = await asOtherRelease(this.context, error);
    if (back && other !== undefined) {
      return `The worker did not join. Its old settings are back. ${other.message}`;
    }
    if (back && error instanceof InterruptedError) {
      return `The worker did not join. Its old settings are back. ${errorMessage(error)}`;
    }
    const why = withoutFinalStop(errorMessage(other ?? error));
    return back
      ? `The worker did not join. Its old settings are back, but it does not run with them: ${why}. Run ${followUp(this.context, "daemon start")}`
      : `The worker did not join, and config.json may still have the new gateway settings: ${why}. Run simlock setup again`;
  }
}

/** why: no error is known to carry the token; this holds for the ones nobody has met yet. */
function withoutToken(text: string, { token }: JoinAnswer): string {
  return text.replaceAll(token, "***");
}

export function busyJoin(busy: string): string {
  return `The worker was not restarted, so it did not join: ${withStop(busy)} Run setup again when that has ended.`;
}

/** why: every way out of `work` but a worker that is connected, or settings the person keeps, puts the old ones back, a signal included. `undo` draws it, and hands on a Ctrl-C that comes as a key meanwhile. */
export async function joining<T>(
  context: CommandContext,
  present: PresentJoin,
  work: (change: JoinChange) => Promise<T>,
  undo: (putBack: (stopped?: AbortSignal) => Promise<void>) => Promise<void> = (putBack) =>
    putBack(),
): Promise<T> {
  const { environment } = context;
  const signalled = new AbortController();
  const stop = (): void => signalled.abort();
  let lost: NotRestoredError | undefined;
  const putBack = async (change: JoinChange, hurry: boolean): Promise<void> => {
    if (!change.undoes) return;
    try {
      await undo((stopped) => change.putBack(hurry, stopped));
    } catch (error: unknown) {
      if (error instanceof NotRestoredError) lost = error;
      throw error;
    }
  };
  for (const signal of HELD_SIGNALS) environment.signals.on(signal, stop);
  try {
    return await holdingSignals(environment, async (held) => {
      const change = new JoinChange(context, present, signalled.signal, held);
      let hurry = false;
      try {
        return await work(change);
      } catch (error: unknown) {
        hurry = error instanceof InterruptedError;
        // why: a Ctrl-C at a question is a stop too, which bounds the waits of the undoing.
        if (hurry) held.stop();
        // why: what the stop found of the worker is out of date once the undoing has started it again.
        throw hurry && change.undoes ? new InterruptedError() : error;
      } finally {
        await putBack(change, hurry);
      }
    });
  } catch (error: unknown) {
    throw lost ?? error;
  } finally {
    for (const signal of HELD_SIGNALS) environment.signals.off(signal, stop);
  }
}

/** why: a short look, for a join that is left as it is. */
export async function gatewayNow({
  environment,
  token,
}: CommandContext): Promise<GatewayStatus | undefined> {
  const status = await askDaemon(
    environment,
    token,
    (client) => client.getStatus(),
    () => null,
  );
  return status?.gateway;
}

export function leftJoined(url: string, now: GatewayStatus | undefined): string {
  const reason = now?.reason === undefined ? "" : `: ${withoutFinalStop(now.reason)}`;
  const state = now === undefined ? "" : ` (${now.state}${reason})`;
  return `This worker stays joined to ${shownAddress(url)}${state}`;
}
