import type { Identity } from "../../auth/index.js";
import { alreadyOpen, frontReply, leaseEndedByHost, workerUnreachable } from "../shared/replies.js";
import { leaseCallFields, leaseIdOf, replyData } from "../shared/rpc.js";
import { asRecord } from "../shared/selectors.js";
import {
  BACKEND_OF_PLATFORM,
  forwardedBody,
  holderReply,
  refusalFor,
  replyFacts,
  type AllocateArguments,
} from "./allocate.js";
import type { ScopedView } from "./attached-map.js";
import { exchange, relay, unreachableReply, type FrontContext } from "./context.js";
import type { AdoptableLease } from "./host-link.js";

type Scope = NonNullable<Identity["scope"]>;

function openRequest(
  { request, call }: AllocateArguments,
  facts: AdoptableLease,
  ceiling: number,
): Request {
  // why: the open names no platform, so the device decides it and the backend that rents it.
  const body = forwardedBody(call, facts, facts.address, ceiling);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    body: JSON.stringify({
      ...body,
      params: {
        ...body.params,
        backend: BACKEND_OF_PLATFORM[facts.platform],
        platform: facts.platform,
      },
    }),
    headers,
    method: "POST",
    signal: request.signal,
  });
}

// why: an open of the owner's own agent-device call, still open or waiting under the lease's id, holds agent-device's one place on it.
// why: after a restart the owner's map is empty until its next call, and the link still lists the lease the owner's front made, so that lease counts as held too.
function ownerHolds(context: FrontContext, identity: Identity, leaseId: string): boolean {
  const owner = (context.scoped as ScopedView).ownerMap;
  const held = owner.get(leaseId);
  return (
    (held !== undefined && held.endedAt === undefined) ||
    owner.waitingIds().includes(leaseId) ||
    (held === undefined &&
      (context.link.adoptable?.(identity) ?? []).some((lease) => lease.leaseId === leaseId))
  );
}

// why: the map entry of the handed-over lease, from what the link knows of its device.
export function attachedEntry(facts: AdoptableLease, identity: Identity) {
  return {
    address: facts.address,
    bootTarget: facts.target,
    deadline: facts.ttlDeadline,
    identity,
    model: facts.model,
    physical: facts.physical === true,
    platform: facts.platform,
    target: facts.target,
    ttlMs: facts.ttlMs,
  };
}

// why: a lease whose grant the front no longer holds is over, or its worker is out of reach; the entry begun for this open goes.
async function noFacts(
  context: FrontContext,
  { identity, call }: AllocateArguments,
  scope: Scope,
): Promise<Response> {
  context.attached.drop(scope);
  const seen = await context.link.status(scope.leaseId, identity);
  return frontReply(seen.state === "unreachable" ? workerUnreachable() : leaseEndedByHost(), call);
}

// why: a handover credential names its lease, so `open` leases nothing: agent-device opens its own lease, under the id the CLI made up, on the handed-over lease's device.
export async function attach(
  context: FrontContext,
  arguments_: AllocateArguments,
): Promise<Response | undefined> {
  const { identity, call } = arguments_;
  const scope = identity.scope as Scope;
  const refused = refusalFor(call.params, false);
  if (refused !== undefined) return frontReply(refused, call);
  const leaseId = leaseIdOf(leaseCallFields(call.params).leaseId) as string;
  const attachment = ownerHolds(context, identity, scope.leaseId)
    ? undefined
    : context.attached.begin(context, scope);
  if (attachment === undefined) {
    return frontReply(alreadyOpen(scope.leaseId), call);
  }
  const facts = context.link.attachedLease?.(identity);
  if (facts === undefined) return noFacts(context, arguments_, scope);
  const holder = await context.link.status(scope.leaseId, identity);
  if (holder.state !== "running" || holder.leaseMaxTtlMs === undefined) {
    context.attached.drop(scope);
    return frontReply(holderReply(holder), call);
  }
  const reply = await exchange(
    context,
    openRequest(arguments_, facts, holder.leaseMaxTtlMs),
    identity,
    "allocate",
    leaseId,
  );
  // why: an open the CLI hung up on is the host's to settle, since agent-device may hold a lease the agent was never told of.
  if (reply.reading.kind !== "success" || arguments_.request.signal.aborted) {
    context.attached.drop(scope);
    if (arguments_.request.signal.aborted) return undefined;
    return reply.reading.kind === "error"
      ? relay(reply)
      : unreachableReply(reply, call, "agent-device did not answer the allocate");
  }
  // why: the host chose the lease id agent-device made, and the CLI uses the id the reply names from then on (X37).
  const named = leaseIdOf(asRecord(replyData(reply.reading.result)?.["lease"])?.["leaseId"]);
  if (named === undefined) {
    context.attached.drop(scope);
    return unreachableReply(reply, call, "agent-device did not name the lease it made");
  }
  attachment.map.add(named, {
    ...attachedEntry(facts, identity),
    ...(call.params["retainOnClose"] === true ? { retainOnClose: true } : {}),
    ...replyFacts(reply.reading.result),
  });
  attachment.open(named);
  return relay(reply);
}
