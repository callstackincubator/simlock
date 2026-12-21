import type { ModuleMount } from "../../modules/index.js";
import type { Identity } from "../../auth/index.js";
import { FRONT_MOUNT, FRONT_PREFIX, LEASE_HEADER, RESTORE_HEADER } from "../shared/paths.js";
import {
  failure,
  frontReply,
  isUnreachableAnswer,
  leaseEndedIdle,
  leaseNotOpen,
  notAvailable,
  refusal,
  workerUnreachable,
  type FrontReply,
} from "../shared/replies.js";
import { isKnownRoute } from "../shared/routes.js";
import { commandName, asRecord } from "../shared/selectors.js";
import {
  classifyCall,
  commandLeaseId,
  leaseCallFields,
  leaseIdOf,
  methodName,
  readRpcBody,
  type CallClass,
  type RpcRead,
} from "../shared/rpc.js";
import { allocate } from "./allocate.js";
import { attach, attachedEntry } from "./attach.js";
import { relay, simlockIdOf, type FrontContext } from "./context.js";
import { FrontMap } from "./front-map.js";
import { anyUnreachable, devicesThroughGateway, filterDevices } from "./devices-filter.js";
import { withoutWorkerPaths } from "./worker-paths.js";
import { heartbeat } from "./heartbeat.js";
import type { LinkStatus } from "./host-link.js";
import { releaseEndedLeases } from "./ended.js";
import { answerLostLease, sentWithoutHeartbeat } from "./lost-lease.js";
import { answerBoot, checkBootLease, isBootCall } from "./boot.js";
import { answerOrientation, isOrientationCall } from "./orientation.js";
import { release } from "./release.js";
import { checkRequest } from "./request-rules.js";
import { errorMessage } from "../../shared/error-message/index.js";

type RpcRequest = RpcRead & { readonly kind: "request" };

interface Routed {
  readonly identity: Identity;
  readonly kind: CallClass;
  readonly leaseMaxTtlMs: number | undefined;
  readonly read: RpcRequest;
  readonly request: Request;
}

// why: the lease id the link's status and a command's route are read with; a new lease has none yet, so its status is read without one.
function leaseOf(
  kind: CallClass,
  read: RpcRead & { readonly kind: "request" },
): string | undefined {
  if (kind === "heartbeat" || kind === "release") {
    return leaseIdOf(leaseCallFields(read.params).leaseId);
  }
  return kind === "command" ? commandLeaseId(read.params) : undefined;
}

// why: under a handover identity a command that names no lease belongs to the attached one, as every call is held to it.
function heldLease(
  context: FrontContext,
  kind: CallClass,
  read: RpcRead & { readonly kind: "request" },
): string | undefined {
  return (
    leaseOf(kind, read) ?? (kind === "command" ? context.scoped?.agentDeviceLeaseId : undefined)
  );
}

// why: a handover identity is held to the lease it opened agent-device on: another lease, the owner's included, is refused, and until an open there is nothing to call but `devices` (X34).
function scopedRefusal(
  context: FrontContext,
  kind: CallClass,
  read: RpcRead & { readonly kind: "request" },
): FrontReply | undefined {
  const view = context.scoped;
  if (view === undefined || kind === "allocate") return undefined;
  if (view.agentDeviceLeaseId === undefined)
    return isDevicesCall(read) ? undefined : leaseNotOpen();
  const named = leaseOf(kind, read);
  return named === undefined || named === view.agentDeviceLeaseId
    ? undefined
    : refusal(`refused: lease ${named} is not one of yours`, 403);
}

const AGENT_TOKEN_ONLY = "refused: agent-device through simlock needs an agent token";
const CLIENT_GONE = 499;
// why: the agent-device CLI counts a /health answer of 500 or more as an unreachable daemon and prints only "Remote daemon is unavailable"; a lower status lets its first RPC run and print the reason.
const HEALTH_STATUS = 200;

function carry(request: Request, body: string): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    body,
    headers,
    method: request.method,
    signal: request.signal,
  });
}

// why: the allocate keeps cleaning up (cancel, release) after the CLI hung up, while the handler answers at once.
function untilHangUp(signal: AbortSignal, work: Promise<Response | undefined>): Promise<Response> {
  const gone = new Promise<Response>((resolve) => {
    const answer = () => resolve(new Response(null, { status: CLIENT_GONE }));
    if (signal.aborted) answer();
    else signal.addEventListener("abort", answer, { once: true });
  });
  return Promise.race([work.then((response) => response ?? gone), gone]);
}

const FAILED_BODY_LOG_CHARS = 500;

// why: `devices` names no lease, so a gateway with no capable worker still answers "try again" when one of the token's own leases is only unreachable.
async function notRunning(
  context: FrontContext,
  identity: Identity,
  read: RpcRequest,
  status: Exclude<LinkStatus, { state: "running" }>,
): Promise<Response> {
  if (
    status.state === "unavailable" &&
    !(
      isDevicesCall(read) &&
      context.link.readsLeaseHeader &&
      (await anyUnreachable(context, identity, context.map.liveOf(identity.principal)))
    )
  ) {
    return frontReply(notAvailable(status.reason, status.retriable), read);
  }
  return frontReply(workerUnreachable(), read);
}

async function handleRpc(
  context: FrontContext,
  request: Request,
  identity: Identity,
): Promise<Response> {
  const read = await readRpcBody(request);
  if (read.kind === "too-large") {
    return frontReply(refusal("refused: request body over 1 MiB"), { id: null });
  }
  if (read.kind === "malformed") {
    return frontReply(refusal("refused: send one JSON-RPC request"), { id: null });
  }
  const kind = classifyCall(read.method, read.params);
  const scopedRefused = scopedRefusal(context, kind, read);
  if (scopedRefused !== undefined) return frontReply(scopedRefused, read);
  const status = await context.link.status(heldLease(context, kind, read), identity);
  if (status.state !== "running") return notRunning(context, identity, read, status);
  if (kind === "wrapped-lease") {
    return frontReply(refusal("refused: send lease calls as lease RPCs"), read);
  }
  const refused = await checkBootLease(
    context,
    identity,
    read,
    kind,
    heldLease(context, kind, read),
  );
  if (refused !== undefined) return refused;
  const checked = await checkRequest(context, identity, read, status.platforms, request);
  if (checked.kind === "refused") return frontReply(checked.reply, read);
  return routeCall(context, {
    identity,
    kind,
    leaseMaxTtlMs: status.leaseMaxTtlMs,
    read: checked.read,
    request,
  });
}

async function routeCall(
  context: FrontContext,
  { identity, kind, leaseMaxTtlMs, read, request }: Routed,
): Promise<Response> {
  if (kind === "allocate") {
    const open = identity.scope === undefined ? allocate : attach;
    const work = open(context, { call: read, identity, request }).catch((error: unknown) => {
      context.logger.error("agent-device allocate failed", {
        message: errorMessage(error),
      });
      return frontReply(failure("agent-device allocate failed"), read);
    });
    return untilHangUp(request.signal, work);
  }
  if (isBootCall(kind, read)) {
    return answerBoot(context, identity, read, heldLease(context, kind, read));
  }
  const forwarded = carry(request, read.text);
  if (kind === "heartbeat") {
    return heartbeat(context, { call: read, identity, leaseMaxTtlMs, request: forwarded });
  }
  if (kind === "release") return release(context, identity, read, forwarded);
  const leaseId = heldLease(context, kind, read);
  if (leaseId === undefined) return forwardCommand(context, forwarded, identity, read, leaseId);
  if (context.idleEnded?.has(simlockIdOf(context, leaseId)) === true) {
    return frontReply(leaseEndedIdle(), read);
  }
  return runCommand(context, request, identity, read, { leaseId, leaseMaxTtlMs });
}

async function runCommand(
  context: FrontContext,
  request: Request,
  identity: Identity,
  read: RpcRequest,
  {
    leaseId,
    leaseMaxTtlMs,
  }: { readonly leaseId: string; readonly leaseMaxTtlMs: number | undefined },
): Promise<Response> {
  const endRenewals = context.renewals.begin(
    context,
    leaseId,
    identity.principal,
    context.maxRunMs,
  );
  const endUse = context.leaseUse?.hold(simlockIdOf(context, leaseId)) ?? (() => undefined);
  const end = (): void => {
    // why: `carry` builds a Request carrying `request.signal`, whose finalizer holds that signal strongly; keeping `end` attached closes over `runCommand`'s `request` and prevents collection for the life of the process.
    request.signal.removeEventListener("abort", end);
    endRenewals();
    endUse();
  };
  request.signal.addEventListener("abort", end, { once: true });
  try {
    const response = await forwardCommand(
      context,
      carry(request, read.text),
      identity,
      read,
      leaseId,
    );
    if (isUnreachableAnswer(response)) {
      end();
      return response;
    }
    const lost = sentWithoutHeartbeat(read)
      ? await answerLostLease(context, identity, {
          call: read,
          leaseId,
          leaseMaxTtlMs,
          request,
          resend: () => forwardCommand(context, carry(request, read.text), identity, read, leaseId),
          response,
        })
      : undefined;
    if (lost !== undefined) return untilBodyEnds(lost, end);
    releaseEndedLeases(context, identity, response, closesSession(read) ? leaseId : undefined);
    return untilBodyEnds(response, end);
  } catch (error) {
    end();
    throw error;
  }
}

// why: a command counts as running until its body has gone out, since the stream is what the CLI waits on.
export function untilBodyEnds(response: Response, end: () => void): Response {
  if (response.body === null) {
    end();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async cancel(reason) {
      end();
      await reader.cancel(reason);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          end();
        } else controller.enqueue(value);
      } catch (error) {
        end();
        controller.error(error);
      }
    },
  });
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function runs(read: RpcRequest, wanted: string): boolean {
  if (methodName(read.method) !== "command") return false;
  const params = asRecord(read.params);
  const name = commandName(params?.["command"]);
  if (name === wanted) return true;
  const steps = asRecord(params?.["flags"])?.["batchSteps"];
  return (
    name === "batch" &&
    Array.isArray(steps) &&
    steps.some((step) => commandName(asRecord(step)?.["command"]) === wanted)
  );
}

function closesSession(read: RpcRequest): boolean {
  return runs(read, "close");
}

function isOpenCall(read: RpcRequest): boolean {
  return runs(read, "open");
}

function isDevicesCall(read: RpcRequest): boolean {
  return (
    methodName(read.method) === "command" &&
    commandName(asRecord(read.params)?.["command"]) === "devices"
  );
}

// why: agent-device answers `devices` with everything its daemon sees, so the answer is cut down before the CLI gets it.
async function forwardCommand(
  context: FrontContext,
  request: Request,
  identity: Identity,
  read: RpcRequest,
  leaseId: string | undefined,
): Promise<Response> {
  if (leaseId !== undefined && isOrientationCall(read)) {
    const answered = await answerOrientation(context, identity, read, leaseId);
    if (answered !== undefined) return answered;
  }
  const isDevices = isDevicesCall(read);
  if (isDevices && context.link.readsLeaseHeader) {
    return devicesThroughGateway(context, {
      forward: (forwarded, held) => passThrough(context, forwarded, identity, read, held),
      identity,
      read,
      request,
    });
  }
  const response = await passThrough(context, request, identity, read, leaseId);
  if (isDevices) return filterDevices(context, identity, response, read);
  return isOpenCall(read) ? withoutWorkerPaths(response) : response;
}

// why: a 5xx from agent-device reaches the CLI as it is, so the reason is only in the body; a copy is read in the background and cut short, so the stream the CLI waits on is not held.
function logFailedReply(context: FrontContext, response: Response): void {
  const status = response.status;
  void readStart(response.clone(), FAILED_BODY_LOG_CHARS)
    .catch(() => "")
    .then((body) => {
      context.logger.warn("agent-device answered a passed-through call with a 5xx", {
        body,
        status,
      });
    });
}

async function readStart(response: Response, chars: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (text.length < chars) {
    const { done, value } = await reader.read();
    if (done) break;
    text += value;
  }
  await reader.cancel().catch(() => undefined);
  return text.slice(0, chars);
}

async function passThrough(
  context: FrontContext,
  request: Request,
  identity: Identity,
  rpc: { readonly id: unknown } | undefined,
  leaseId?: string,
  probe = false,
): Promise<Response> {
  try {
    const response = await context.link.forward(request, identity, leaseId);
    if (response.status >= 500) logFailedReply(context, response);
    return probe ? withoutLeaseAdmission(response) : response;
  } catch (error) {
    const reply = notAvailable(errorMessage(error));
    return frontReply(probe ? { ...reply, status: HEALTH_STATUS } : reply, rpc);
  }
}

const LEASE_ADMISSION = "lease-admission";

function withoutCapability(holder: Record<string, unknown>): void {
  if (Array.isArray(holder["capabilities"])) {
    holder["capabilities"] = holder["capabilities"].filter((name) => name !== LEASE_ADMISSION);
  }
}

// why: a client that sees `lease-admission` in a /health reply (agent-device 0.21.45 or later) sends no heartbeat before a command, and simlock restores or ends a lease in the heartbeat's reply (ADR 0071).
async function withoutLeaseAdmission(response: Response): Promise<Response> {
  const text = await response.text();
  try {
    const body = asRecord(JSON.parse(text) as unknown);
    if (body === undefined) return relay({ response, text });
    withoutCapability(body);
    const upstream = asRecord(body["upstream"]);
    if (upstream !== undefined) withoutCapability(upstream);
    return relay({ response, text: JSON.stringify(body) });
  } catch {
    return relay({ response, text });
  }
}

const TICKET_HEADERS = ["authorization", "x-agent-device-token"] as const;

// why: the relay drops the caller's credentials, so the worker's ticket has none; the CLI sends the ticket's headers with its PUT, which reaches the gateway.
async function withCallerCredentials(request: Request, response: Response): Promise<Response> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    const upload = asRecord(asRecord(body)?.["upload"]);
    if (upload === undefined) return relay({ response, text });
    const headers = { ...asRecord(upload["headers"]) };
    for (const name of TICKET_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    upload["headers"] = headers;
    return relay({ response, text: JSON.stringify(body) });
  } catch {
    return relay({ response, text });
  }
}

type HeaderLease = { readonly leaseId: string | undefined } | { readonly refused: Response };

function readLeaseHeader(request: Request): HeaderLease {
  const header = request.headers.get(LEASE_HEADER);
  if (header === null || header === "") return { leaseId: undefined };
  const leaseId = leaseIdOf(header);
  if (leaseId !== undefined) return { leaseId };
  return {
    refused: frontReply(
      refusal("refused: the x-agent-device-lease-id header is not a lease id"),
      undefined,
    ),
  };
}

// why: a gateway's link refuses another's lease itself; a worker's link takes any lease id, so the front's map says whose it is.
function refuseForeignLease(
  context: FrontContext,
  identity: Identity,
  leaseId: string,
): Response | undefined {
  if (context.scoped === undefined && context.link.stillHeld !== undefined) return undefined;
  if (context.map.get(leaseId)?.identity.principal === identity.principal) return undefined;
  return frontReply(refusal(`refused: lease ${leaseId} is not one of yours`, 403), undefined);
}

// why: a lease the token does not hold, or whose worker cannot serve now, is answered before anything is relayed.
async function refuseLease(
  context: FrontContext,
  identity: Identity,
  leaseId: string,
): Promise<Response | undefined> {
  const foreign = refuseForeignLease(context, identity, leaseId);
  if (foreign !== undefined) return foreign;
  const status = await context.link.status(leaseId, identity);
  if (status.state === "unavailable")
    return frontReply(notAvailable(status.reason, status.retriable), undefined);
  if (status.state === "unreachable") return frontReply(workerUnreachable(), undefined);
  return undefined;
}

// why: a call naming no lease counts as naming the attached one under a handover identity, so its upload ticket carries the caller's credentials as a named one's does.
async function routeByHeader(
  context: FrontContext,
  request: Request,
  identity: Identity,
): Promise<Response> {
  const read = readLeaseHeader(request);
  if ("refused" in read) return read.refused;
  const { leaseId } = read;
  const refused = leaseId === undefined ? undefined : await refuseLease(context, identity, leaseId);
  if (refused !== undefined) return refused;
  const response = await passThrough(context, request, identity, undefined, leaseId);
  const path = new URL(request.url).pathname.slice(FRONT_PREFIX.length);
  const preflight = request.method === "POST" && path === "/upload/preflight";
  const named = leaseId !== undefined || identity.scope !== undefined;
  return preflight && named && response.ok ? withCallerCredentials(request, response) : response;
}

// why: a request naming a lease is judged by that lease's worker, which may be the one that is gone.
function namesLease(context: FrontContext, request: Request, probe: boolean): boolean {
  return (
    context.link.readsLeaseHeader && !probe && (request.headers.get(LEASE_HEADER) ?? "") !== ""
  );
}

function unavailableReply(
  context: FrontContext,
  request: Request,
  status: LinkStatus,
  probe: boolean,
): Response | undefined {
  // why: a handover identity's status is its lease's worker's, so a probe whose worker is gone is answered as a probe is when no worker serves, not with the relay's 503.
  if (status.state === "unreachable" && probe) {
    return frontReply({ ...workerUnreachable(), status: HEALTH_STATUS }, undefined);
  }
  if (status.state !== "unavailable" || namesLease(context, request, probe)) return undefined;
  const reply = notAvailable(status.reason, status.retriable);
  return frontReply(probe ? { ...reply, status: HEALTH_STATUS } : reply, undefined);
}

function beforeOpen(context: FrontContext): boolean {
  return context.scoped !== undefined && context.scoped.agentDeviceLeaseId === undefined;
}

async function handlePlain(
  context: FrontContext,
  request: Request,
  identity: Identity,
): Promise<Response> {
  // why: a handover identity's status is its lease's daemon's, so a phone lease's upload is not refused for the simulator daemon being down.
  const status = await context.link.status(undefined, identity);
  const path = new URL(request.url).pathname.slice(FRONT_PREFIX.length);
  const probe = request.method === "GET" && path === "/health";
  const down = unavailableReply(context, request, status, probe);
  if (down !== undefined) return down;
  if (!isKnownRoute(request.method, path)) {
    return frontReply(refusal(`refused: unknown route ${request.method} ${path}`, 404), undefined);
  }
  // why: until an open there is nothing for an upload or an artifact to belong to, as for an RPC call (X34).
  if (!probe && beforeOpen(context)) return frontReply(leaseNotOpen(), undefined);
  if (probe || !context.link.readsLeaseHeader) {
    return passThrough(context, request, identity, undefined, undefined, probe);
  }
  return routeByHeader(context, request, identity);
}

// why: after a gateway restart the map is empty, so the token's leases are rebuilt from what the gateway knows before any rule reads the map.
function adoptLeases(context: FrontContext, identity: Identity): void {
  for (const lease of context.link.adoptable?.(identity) ?? []) {
    if (context.map.get(lease.leaseId) !== undefined) continue;
    context.map.add(lease.leaseId, {
      address: lease.address,
      bootTarget: lease.target,
      adopted: true,
      deadline: lease.ttlDeadline,
      identity,
      model: lease.model,
      platform: lease.platform,
      ...(lease.physical === undefined ? {} : { physical: lease.physical }),
      target: lease.target,
      ttlMs: lease.ttlMs,
    });
  }
}

// why: a handover identity's calls run against the attached lease's own map; until an open it holds the lease's device alone, which is all `devices` may show (X34), and never the owner's entries.
function scopedContext(context: FrontContext, identity: Identity): FrontContext {
  const scope = identity.scope as NonNullable<Identity["scope"]>;
  // why: while an open waits, the attached entry's own map is still empty, so a call is held as before the open.
  const attachment = context.attached.get(scope);
  if (attachment?.state === "open") return attachment.context;
  const map = new FrontMap(context.clock);
  const facts = context.link.attachedLease?.(identity);
  if (facts !== undefined) map.add(scope.leaseId, attachedEntry(facts, identity));
  return { ...context, map, scoped: { leaseId: scope.leaseId, ownerMap: context.map } };
}

export function createFront(context: FrontContext): ModuleMount {
  return {
    handle: async (request, identity: Identity) => {
      // why: only the front marks a re-allocate, so a client's copy of the mark never reaches the host.
      request.headers.delete(RESTORE_HEADER);
      const isRpc =
        request.method === "POST" && new URL(request.url).pathname === `${FRONT_PREFIX}/rpc`;
      if (identity.role !== "agent") {
        return frontReply(refusal(AGENT_TOKEN_ONLY, 403), isRpc ? { id: null } : undefined);
      }
      const held = identity.scope === undefined ? context : scopedContext(context, identity);
      // why: a handover identity holds only its own lease, so the owner's leases are never rebuilt into its map.
      if (identity.scope === undefined) adoptLeases(held, identity);
      if (isRpc) return handleRpc(held, request, identity);
      return handlePlain(held, request, identity);
    },
    prefix: FRONT_MOUNT,
  };
}
