/**
 * why: The transport-facing half of ADR 0003 §2's dispatcher: the session a transport hands to
 * `dispatch()`, the rejection a dispatcher throws, and the `dispatch()` signature itself.
 *
 * These three declarations live in their own module -- rather than beside the worker's
 * `Dispatcher` in `dispatcher.ts` -- because ADR 0005 §32 gives the contract a *second*
 * implementation: `src/gateway/`'s handlers read worker views and forward over uplinks instead
 * of calling `core`. Both implementations are reached by the same transports (the socket
 * server, the HTTP app), so both need this vocabulary, and the gateway must be able to import
 * it without importing `src/core` through the back door -- which is exactly what importing
 * `dispatcher.ts` would do (`src/gateway/boundary.test.ts` proves it stays core-free).
 *
 * Nothing here imports from `src/core`, `src/drivers`, or `src/http`; the contract module, its
 * zod-inferred types, and the `Clock`/`Logger` port types are the whole dependency surface.
 */
import type { z } from "zod";

import type { EventEnvelope } from "../bus/index.js";
import type { EventsPageRead } from "../history/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { LinkChannel } from "../link/index.js";
import { describeSchemaIssues } from "../contract/errors/index.js";
import {
  requesterIdSchema,
  roleAllows,
  type AuthorizeContext,
  type Effect,
  type OperationDefinition,
  type OperationRole,
  type Role,
  type UsageOutput,
  type leaseProgressSchema,
} from "../contract/index.js";
import { type ComponentProgress, type SeedProgress } from "../contract/relay/index.js";
import { OPERATIONS, type OperationName } from "../contract/operations/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { LiveLeases } from "../auth/index.js";
import { scopeRefusal } from "./dispatch-scope.js";

/**
 * why: Request-scoped progress, as the contract declares it. Structurally identical to `core`'s own
 * `LeaseProgress` (src/core/domain/domain.ts) -- the worker's dispatcher passes one straight
 * through to the other -- but named from the contract here so this module stays core-free.
 */
export type DispatchProgress = z.infer<typeof leaseProgressSchema>;

/** why: the seed a `seed.make` call is about, as its `seed-progress` pushes name it. */
export interface SeedKind {
  readonly platform: "ios" | "android";
  readonly model: string;
  readonly osVersion: string;
  readonly imageTag?: string;
}

// why: what the worker's relay handlers call on a session's relays; the daemon's `RelayConnection` implements it, so the kernel imports no daemon file.
export interface SessionRelays {
  request(
    input: z.infer<(typeof OPERATIONS)["relay.request"]["input"]>,
    push: {
      head(status: number, headers: readonly (readonly [string, string])[]): Promise<void>;
    },
    channel: LinkChannel,
  ): Promise<{ readonly cancelled?: true }>;
  cancel(relayId: string): void;
}

export interface DispatchSession {
  readonly principal: string;
  readonly role: Role;
  /**
   * why: ADR 0005 §27a (narrowed, round 3 review, H3): true only for the one session `owner` was
   * ever meant for -- a worker's own connection to *its own configured gateway*, accepted
   * through `DaemonServer#acceptUplink` and forced to `admin` there regardless of any
   * credential, because that connection's existence already proves the trust chain (this
   * worker dialled `gateway.url`, presenting `gateway.token`, before the connection existed --
   * see `acceptUplink`'s own comment). `role === "admin"` alone used to gate `owner`, but HTTP's
   * `operator` token maps onto that same role (`dispatcher-session.ts`), so any operator bearer
   * credential -- on a plain worker with no gateway anywhere -- passed the same check a real
   * uplink was supposed to require. This field is that narrower, harder-to-forge signal: it
   * reflects how the *connection* was accepted, never anything a `hello` payload can claim, and
   * is left `undefined`/`false` by every other session-building path (HTTP's
   * `buildHttpSession`, an ordinary socket connection's `#session`, and every session a
   * `GatewayDispatcher` itself is ever handed -- nothing forwards *into* a gateway's own front
   * door the way a gateway forwards into a worker, so `owner` is unconditionally refused there
   * now, admin included).
   */
  readonly isGatewayUplink?: boolean;
  readonly name?: string;
  readonly via: "token" | "proxy" | "handover" | "socket" | "uplink";
  // why: set only for a handover credential: the one lease it is held to (ADR 0098 §2).
  readonly scope?: {
    readonly leaseId: string;
    readonly handoverId: string;
    readonly grantedAt: number;
  };
  readonly signOutUrl?: string;
  /** why: Called for each progress update while this specific `lease.request` call is in flight.
   * Ignored by every other operation. */
  readonly onProgress?: (progress: DispatchProgress) => void;
  // why: ADR 0094 §2: aborts when the connection this call came in on closes; set by the socket transport only.
  readonly connectionClosed?: AbortSignal;
  /** why: Called with the stored request's id once this `lease.request` is admitted, or once a repeat
   * of it finds the stored one (`replayed`) -- how the HTTP request resource learns the id it is
   * named by, and that a repeat already has a resource to answer with.
   * Ignored by every other operation. */
  readonly onRequestAdmitted?: (requestId: string, replayed: boolean) => void;
  /**
   * why: Called for each chunk a `device.exec` command writes, as it writes it (ADR 0005 §19a's
   * `output` push family). Ignored by every other operation, and left unset by a transport
   * that has nowhere to put a chunk -- in which case the command still runs and still reports
   * its exit code, and the output is simply not relayed. The same shape as `onProgress`, for
   * the same reason: both are request-scoped pushes, and the dispatcher stays out of framing.
   *
   * **May return a promise**, and the command is stopped at its pipe until that resolves (see
   * `ProcessStreamOptions.onChunk`). A transport returns one when placing a chunk is not
   * instantaneous -- an SSE write, a socket frame -- so a client that reads slowly slows the
   * command rather than filling this process with its output (§19e).
   */
  readonly onOutput?: (
    stream: "stdout" | "stderr",
    chunk: string | Uint8Array,
  ) => void | Promise<void>;
  /**
   * why: Called once, for a `device.exec` call, the moment its process is running -- after every
   * failure that can happen *before* one exists (a refused verb, an unknown tool, an unowned
   * lease, a daemon still starting) and before any output. A transport that has to commit to
   * a response shape uses it as the decision point: HTTP opens its event stream here, so a
   * command that prints nothing for nine minutes still gets its `200` and its keepalives, and
   * an `EXEC_TIMEOUT` always arrives as that stream's terminal event rather than as a status
   * code the client cannot receive any more (ADR 0005 §19e).
   *
   * For a `component.install` call it is the same decision point: the moment the installer
   * admitted the call, after every refusal that comes before an install (the policy, a platform
   * with no driver, a daemon still starting or stopping), so a call that waits behind another
   * download gets its stream at once (ADR 0010 §6). For a gateway's `worker.install-component`
   * it is the moment the targets are resolved, before any worker is asked (§7).
   */
  readonly onStarted?: () => void;
  /** why: Called for each progress update while this `component.install` call is open: `waiting`
   * behind another install on its platform, then `downloading`. Ignored by every other
   * operation, and left unset by a transport with nowhere to put one. A gateway's
   * `worker.install-component` calls it too, with the id of the worker the update came from
   * (ADR 0010 §7). */
  readonly onComponentProgress?: (progress: ComponentProgress, workerId?: string) => void;
  /** why: called for each stage a `seed.make` call reports; the kind is the seed the call is about. Ignored by every other operation. */
  readonly onSeedProgress?: (kind: SeedKind, progress: SeedProgress) => void;
  // why: set by the socket transport only; the relay operations are refused without `isGatewayUplink` before they read it.
  readonly relays?: SessionRelays;
  readonly onRelayHead?: (
    status: number,
    headers: readonly (readonly [string, string])[],
  ) => Promise<void>;
  // why: accepted by the server when it read the `relay.request` line, before the call parked for startup (ADR 0028).
  readonly relayChannel?: LinkChannel;
  /** why: `events.subscribe`/`events.unsubscribe` stay push-shaped (ADR §2: "pushes" stay with the
   * transport), so the dispatcher's handler for them does nothing but call this: `true` to
   * (re)subscribe, returning the new subscription id; `false` to tear an existing one down. */
  readonly manageEventSubscription: (subscribe: boolean) => string | undefined;
}

/** why: Thrown for a role/ownership rejection or a malformed request; `DaemonServer` maps this the
 * same way it already maps its own protocol errors (see `errorCode` in `server.ts`), and
 * `classifyError` trusts its `code` verbatim (see `error-code.ts`). */
export class DispatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "DispatchError";
  }
}

// why: the principal stands in for a request that names no requesterId, so it meets the same format; it arrives at `hello`, not in the request. Both dispatchers use it.
export function principalAsRequester(principal: string): string {
  const parsed = requesterIdSchema.safeParse(principal);
  if (!parsed.success) {
    throw new DispatchError(
      "BAD_REQUEST",
      parsed.error.issues[0]?.message ?? "requesterId is not valid",
    );
  }
  return parsed.data;
}

// why: the one handler both dispatchers use; `name` absent means the principal.
export function identityGet(_input: unknown, session: DispatchSession) {
  return {
    principal: session.principal,
    name: session.name ?? session.principal,
    role: session.role,
    via: session.via,
    ...(session.signOutUrl === undefined ? {} : { signOutUrl: session.signOutUrl }),
  };
}

/**
 * why: What a transport needs from a dispatcher, and all it needs: one call that takes an operation
 * name, a raw input, and a session. `Dispatcher` (worker, `dispatcher.ts`) and
 * `GatewayDispatcher` (`src/gateway/dispatcher.ts`) both satisfy it, which is what lets
 * `DaemonServer` serve either without knowing which mode it is running in (ADR 0005 §32:
 * "the gateway is a second implementation of the daemon contract's handlers, not a second
 * contract").
 */
export interface ContractDispatcher {
  dispatch<Op extends OperationName>(
    operation: Op,
    rawInput: unknown,
    session: DispatchSession,
  ): Promise<z.infer<(typeof OPERATIONS)[Op]["output"]>>;
}

/**
 * why: A handler, erased to `never` input so a lookup table can hold every operation's handler side
 * by side. Each implementation keeps its own strongly-typed handler declarations (see
 * `Dispatcher`'s `Handler<Op>` and the gateway's) and only the table erases them; `runDispatch`
 * casts the already-schema-validated input back to `never` at the one call site that needs it.
 */
export type ErasedHandler = (input: never, session: DispatchSession) => Promise<unknown> | unknown;

export interface DispatchPipeline {
  /** why: Handler per operation. An operation with no entry answers `UNKNOWN_REQUEST` -- which is
   * how `daemon.stop` (intercepted by the transport) never reaches a handler. */
  readonly handlers: Partial<Record<OperationName, ErasedHandler>>;
  /** why: The two live lookups an `authorize` hook needs (ADR 0003 §1's `ownsLease`). A dispatcher
   * with no lease state of its own may leave this out: an absent context answers `undefined`
   * for both lookups, which every hook treats as authorized on purpose, so the handler's own
   * error surfaces instead of a misleading `FORBIDDEN`. */
  readonly authorizeLookups?: Pick<
    AuthorizeContext,
    "leaseRequesterId" | "ownerId" | "pendingRequestOwner"
  >;
  /** why: ADR 0003 §2 step 4: every operation but `status.get` parks here before its handler runs.
   * Omitted when there is nothing to wait for. */
  readonly awaitReady?: () => Promise<void>;
  // why: a handover identity is read against its lease's own state at every call, so a lease that ended cuts a session opened before (ADR 0098 §3).
  readonly liveLeases?: LiveLeases;
  /** why: Called when a handler's result fails its contract output schema -- always a daemon-side
   * bug, so both implementations log it before the caller sees a generic `INTERNAL`. */
  readonly onOutputMismatch?: (operation: string, issues: readonly unknown[]) => void;
  /** why: Writes the one `operation` line per call to the daemon log. Omitted, nothing is logged.
   * A success is `info` for a `write` and `debug` for a `read`; a failure, including one
   * refused before its handler, is `info`, or `error` when its code is `INTERNAL`. */
  readonly observe?: DispatchObserver;
}

/**
 * why: What `runDispatch` needs to write a call's `operation` line. `codeOf` is the transport's own
 * error classifier, injected so this module never imports `src/core` (see the module comment).
 */
export interface DispatchObserver {
  readonly clock: Clock;
  readonly logger: Logger;
  /** why: The error's code; `INTERNAL` for anything it does not recognize. */
  codeOf(error: unknown): string;
}

/**
 * why: ADR 0003 §2's ordering, once, for both implementations of the contract: parse input, role
 * check, `authorize` hook, park on startup readiness, call handler, parse output. Handlers
 * never see a raw payload or run their own role/ownership check -- both already happened by
 * the time a handler's body runs.
 *
 * Shared rather than copied because it *is* the contract's enforcement: a gateway that checked
 * roles slightly differently from a worker would be a second contract wearing the first one's
 * name (§32 says the gateway is a second set of handlers, and nothing else).
 */
export async function runDispatch<Op extends OperationName>(
  operation: Op,
  rawInput: unknown,
  session: DispatchSession,
  pipeline: DispatchPipeline,
): Promise<z.infer<(typeof OPERATIONS)[Op]["output"]>> {
  const observe = pipeline.observe;
  if (observe === undefined) return dispatchSteps(operation, rawInput, session, pipeline, {});
  const startedAt = observe.clock.now();
  const call: ObservedCall = {};
  try {
    const output = await dispatchSteps(operation, rawInput, session, pipeline, call);
    logOperation(observe, operation, session, call, observe.clock.now() - startedAt, { ok: true });
    return output;
  } catch (error) {
    logOperation(observe, operation, session, call, observe.clock.now() - startedAt, {
      ok: false,
      error,
    });
    throw error;
  }
}

/** why: What `dispatchSteps` learned about a call that its `operation` line reports. */
interface ObservedCall {
  input?: unknown;
  effect?: Effect;
}

/**
 * why: The one place an `operation` line is built (architecture rule 10). It names the operation,
 * who asked, how long it took and how it ended -- the request, never what it changed (ADR
 * 0006 §3). From the input only `leaseId` and `requesterId`, as claimed: nothing else in an
 * input is safe to assume free of secrets, and nothing from the output is logged at all. A
 * failure's `message` is logged only once the input has been validated (see below).
 */
function logOperation(
  observe: DispatchObserver,
  operation: string,
  session: DispatchSession,
  call: ObservedCall,
  durationMs: number,
  outcome: { readonly ok: true } | { readonly ok: false; readonly error: unknown },
): void {
  const fields: Record<string, unknown> = {
    operation,
    principal: session.principal,
    role: session.role,
    durationMs,
    ...pickString(call.input, "leaseId"),
    ...pickString(call.input, "requesterId"),
  };
  if (outcome.ok) {
    if (call.effect === "write") observe.logger.info("operation", fields);
    else observe.logger.debug("operation", fields);
    return;
  }
  const { error } = outcome;
  const code = observe.codeOf(error);
  // why: Until the input has passed its schema, the error describes the raw wire input -- a schema
  // issue quotes the rejected value and unknown key names -- so only the code is logged.
  const failed = {
    ...fields,
    code,
    ...(call.input === undefined ? {} : { message: errorMessage(error) }),
  };
  if (code === "INTERNAL") observe.logger.error("operation", failed);
  else observe.logger.info("operation", failed);
}

function pickString(input: unknown, key: string): Record<string, string> {
  if (typeof input !== "object" || input === null) return {};
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? { [key]: value } : {};
}

async function dispatchSteps<Op extends OperationName>(
  operation: Op,
  rawInput: unknown,
  session: DispatchSession,
  pipeline: DispatchPipeline,
  call: ObservedCall,
): Promise<z.infer<(typeof OPERATIONS)[Op]["output"]>> {
  // why: "Generic-over-a-closed-union" cast: `OPERATIONS[operation]` for a generic `Op` collapses to
  // a union across every operation, and TypeScript refuses to call a union of functions
  // (`.role`, `.authorize`) with a generically-typed argument even though each concrete
  // instantiation is sound. `OPERATIONS` is a closed, exhaustively-typed record validated by
  // its own test suite -- this cast trusts that shape, not the runtime, unlike `input as never`
  // below (which truly is unverified until `parseDispatchInput` runs).
  const definition = OPERATIONS[operation] as unknown as OperationDefinition;
  const handler = pipeline.handlers[operation];
  if (handler === undefined) {
    throw new DispatchError("UNKNOWN_REQUEST", `Unknown request type: ${operation}`);
  }

  const input = parseDispatchInput(definition.input, rawInput ?? {});
  call.input = input;
  call.effect =
    typeof definition.effect === "function" ? definition.effect(input) : definition.effect;
  checkAccess(operation, definition, input, session, pipeline);

  // why: `daemon.update {query}` answers at once while the daemon is starting, because the updater and `simlock update` read a daemon that has not converged yet; it starts nothing, so it needs no converged daemon.
  const isQuery = operation === "daemon.update" && (input as { query?: boolean }).query === true;
  if (operation !== "status.get" && !isQuery) {
    await pipeline.awaitReady?.();
    // why: the wait can outlast the scope's lease, and renew and release forward only the lease id, so the grant is checked again once the daemon is ready.
    refuseEndedScope(session, pipeline);
  }

  const output = await handler(input as never, session);
  return parseDispatchOutput(
    definition.output,
    output,
    operation,
    pipeline.onOutputMismatch,
  ) as z.infer<(typeof OPERATIONS)[Op]["output"]>;
}

/** why: ADR 0003 §2's role check, then the operation's `authorize` hook. Throws `FORBIDDEN`. */
function checkAccess(
  operation: string,
  definition: OperationDefinition,
  input: unknown,
  session: DispatchSession,
  pipeline: DispatchPipeline,
): void {
  refuseEndedScope(session, pipeline);
  const refusal =
    session.scope === undefined
      ? undefined
      : scopeRefusal(operation as OperationName, input, session.scope);
  if (refusal !== undefined) throw new DispatchError("FORBIDDEN", refusal);
  const requiredRole: OperationRole =
    typeof definition.role === "function" ? definition.role(input) : definition.role;
  if (!roleAllows(session.role, requiredRole)) {
    throw new DispatchError(
      "FORBIDDEN",
      `Operation ${operation} requires role ${requiredRole}, session is ${session.role}`,
    );
  }
  const authorize = definition.authorize;
  if (authorize !== undefined && !authorize(input, authorizeContext(session, pipeline))) {
    throw new DispatchError("FORBIDDEN", `Not authorized for ${operation}`);
  }
}

// why: a session held open past its lease's end must not reach a later lease the same owner takes under the same chosen id, so the lease's `grantedAt` the credential was made for is compared on every call (ADR 0098 §3).
function refuseEndedScope(session: DispatchSession, pipeline: DispatchPipeline): void {
  const scope = session.scope;
  if (scope === undefined || pipeline.liveLeases === undefined) return;
  const lease = pipeline.liveLeases.liveLease(scope.leaseId);
  if (
    lease.state === "live" &&
    lease.ownerId === session.principal &&
    lease.grantedAt === scope.grantedAt
  ) {
    return;
  }
  throw new DispatchError("UNAUTHENTICATED", "Unknown bearer token");
}

/** why: An absent lookup answers `undefined`, which every hook treats as authorized on purpose (see
 * `DispatchPipeline.authorizeLookups`). */
function authorizeContext(session: DispatchSession, pipeline: DispatchPipeline): AuthorizeContext {
  const none = (): undefined => undefined;
  const lookups = pipeline.authorizeLookups;
  return {
    leaseRequesterId: lookups?.leaseRequesterId ?? none,
    ownerId: lookups?.ownerId ?? none,
    pendingRequestOwner: lookups?.pendingRequestOwner ?? none,
    principal: session.principal,
    role: session.role,
  };
}

function parseDispatchInput<Output>(schema: z.ZodType<Output>, value: unknown): Output {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new DispatchError("BAD_REQUEST", describeSchemaIssues(result.error.issues));
}

/**
 * why: Validates a handler's return value against its contract output schema before it goes on the
 * wire. A mismatch is always a daemon-side bug (the schema or the mapping is wrong -- never
 * loosen the schema to whatever happens to be emitted), so it is reported to
 * `onOutputMismatch` and then thrown as a plain `Error`, which maps to `INTERNAL`. `.parse`
 * is deliberately non-strict: an additive field a handler starts returning before its schema
 * declares it is dropped, not a failure -- only a missing or mistyped *declared* field is a
 * bug worth failing loudly over.
 */
function parseDispatchOutput<Output>(
  schema: z.ZodType<Output>,
  value: unknown,
  operationName: string,
  onMismatch?: (operation: string, issues: readonly unknown[]) => void,
): Output {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  onMismatch?.(operationName, result.error.issues);
  throw new Error(
    `Internal: ${operationName} produced a response that does not match its contract output schema`,
  );
}

export async function usageAnswer(
  read: Promise<
    | { readonly kind: "figures"; readonly usage: UsageOutput }
    | { readonly kind: "not-kept"; readonly oldestTs: number }
    | { readonly kind: "unavailable" }
  >,
): Promise<UsageOutput> {
  let result: Awaited<typeof read>;
  try {
    result = await read;
  } catch (error) {
    throw new DispatchError(
      "INTERNAL",
      `The usage figures could not be read: ${errorMessage(error)}`,
    );
  }
  if (result.kind === "figures") return result.usage;
  if (result.kind === "unavailable") {
    throw new DispatchError(
      "HISTORY_UNAVAILABLE",
      "The history could not be opened, so no figures can be read; see daemon.log.",
    );
  }
  throw new DispatchError(
    "HISTORY_NOT_KEPT",
    `The history does not reach back to the end of that window; its figures start at ${new Date(result.oldestTs).toISOString()}.`,
    { oldestTs: result.oldestTs },
  );
}

export async function eventsPageAnswer(read: Promise<EventsPageRead>): Promise<EventEnvelope[]> {
  let result: EventsPageRead;
  try {
    result = await read;
  } catch (error) {
    throw new DispatchError("INTERNAL", `The events could not be read: ${errorMessage(error)}`);
  }
  if (result.kind === "events") return result.events;
  if (result.kind === "unavailable") {
    throw new DispatchError(
      "HISTORY_UNAVAILABLE",
      "The history could not be read, so no older events can be returned; see daemon.log.",
    );
  }
  throw new DispatchError(
    "HISTORY_NOT_KEPT",
    `The history does not hold that event; it starts at ${new Date(result.oldestTs).toISOString()}.`,
    { oldestTs: result.oldestTs },
  );
}
