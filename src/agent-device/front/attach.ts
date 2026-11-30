import type { Identity } from "../../auth/index.js";
import {
  frontReply,
  leaseEndedByHost,
  refusal,
  workerUnreachable,
  type FrontReply,
} from "../shared/replies.js";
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
import {
  ALLOCATE_SCOPE_KEYS,
  REPLY_SCOPE_KEYS,
  exchange,
  leaseCall,
  releaseAgentDevice,
  relay,
  scopeOf,
  unreachableReply,
  type Exchange,
  type FrontContext,
} from "./context.js";
import type { AdoptableLease } from "./host-link.js";

// why: the id an open names is agent-device's, and the map is keyed by it, so an id the owner's token or another handover holds is never this credential's to take over.
function heldByAnother(context: FrontContext, identity: Identity, leaseId: string): boolean {
  const entry = context.map.get(leaseId);
  // why: an entry an earlier grant of this same lease made is the lease's own lineage, and this open replaces it.
  if (entry !== undefined) {
    return (
      entry.identity.principal !== identity.principal ||
      entry.simlockLeaseId !== identity.scope?.leaseId
    );
  }
  return (
    context.map.waitingIds().includes(leaseId) ||
    (context.link.adoptable?.(identity) ?? []).some((lease) => lease.leaseId === leaseId)
  );
}

function openRefusal(
  context: FrontContext,
  identity: Identity,
  leaseId: string,
): FrontReply | undefined {
  if (heldByAnother(context, identity, leaseId)) {
    return refusal(`refused: lease ${leaseId} is not one of yours`, 403);
  }
  // why: an open still waiting on agent-device holds the lease's one place as much as an open that answered.
  if (
    context.map.liveOf(identity).length > 0 ||
    !context.map.beginOpening(identity.scope?.leaseId as string)
  ) {
    return refusal(
      `refused: lease ${identity.scope?.leaseId} is already open in agent-device; close it first`,
    );
  }
  return undefined;
}

// why: a handover credential names its lease, so `open` leases nothing: agent-device opens its own lease, under the id the CLI made up, on the handed-over lease's device, and the map keeps both ids.
export async function attach(
  context: FrontContext,
  arguments_: AllocateArguments,
): Promise<Response | undefined> {
  const { identity, call } = arguments_;
  const refused = refusalFor(call.params, false);
  if (refused !== undefined) return frontReply(refused, call);
  const leaseId = leaseIdOf(leaseCallFields(call.params).leaseId) as string;
  const turnedAway = openRefusal(context, identity, leaseId);
  if (turnedAway !== undefined) return frontReply(turnedAway, call);
  try {
    return await open(context, arguments_, leaseId);
  } finally {
    context.map.endOpening(identity.scope?.leaseId as string);
  }
}

function openRequest(
  { request, call }: AllocateArguments,
  facts: AdoptableLease,
  ceiling: number,
): Request {
  // why: the open names no platform, so the device decides it and the backend that rents it.
  const body = forwardedBody(call, facts, facts.address, ceiling);
  return new Request(request.url, {
    body: JSON.stringify({
      ...body,
      params: {
        ...body.params,
        backend: BACKEND_OF_PLATFORM[facts.platform],
        platform: facts.platform,
      },
    }),
    headers: leaseCall(request, "agent_device.lease.allocate", {}, null).headers,
    method: "POST",
  });
}

async function open(
  context: FrontContext,
  arguments_: AllocateArguments,
  leaseId: string,
): Promise<Response | undefined> {
  const { identity, call } = arguments_;
  const facts = context.link.attachedLease?.(identity);
  if (facts === undefined) {
    // why: a gateway that has not read the lease's worker cannot tell a lease that ended from one it cannot see.
    const seen = await context.link.status(identity.scope?.leaseId, identity);
    return frontReply(
      seen.state === "unreachable" ? workerUnreachable() : leaseEndedByHost(),
      call,
    );
  }
  const holder = await context.link.status(leaseId, identity);
  if (holder.state !== "running" || holder.leaseMaxTtlMs === undefined) {
    return frontReply(holderReply(holder), call);
  }
  const forwarded = openRequest(arguments_, facts, holder.leaseMaxTtlMs);
  const reply = await exchange(context, forwarded, identity, "allocate", leaseId);
  return answer(context, arguments_, { facts, leaseId, reply });
}

interface Opened {
  readonly facts: AdoptableLease;
  readonly leaseId: string;
  readonly reply: Exchange;
}

async function answer(
  context: FrontContext,
  { request, identity, call }: AllocateArguments,
  { facts, leaseId, reply }: Opened,
): Promise<Response | undefined> {
  if (reply.reading.kind === "error") return relay(reply);
  if (reply.reading.kind !== "success") {
    await releaseAgentDevice(
      context,
      request,
      identity,
      leaseId,
      scopeOf(call.params, ALLOCATE_SCOPE_KEYS),
    );
    return unreachableReply(reply, call, "agent-device did not answer the allocate");
  }
  if (request.signal.aborted) {
    await releaseAgentDevice(
      context,
      request,
      identity,
      leaseId,
      scopeOf(asRecord(replyData(reply.reading.result)?.["lease"]), REPLY_SCOPE_KEYS),
    );
    return undefined;
  }
  context.map.add(leaseId, {
    address: facts.address,
    bootTarget: facts.target,
    deadline: facts.ttlDeadline,
    identity,
    model: facts.model,
    physical: facts.physical === true,
    platform: facts.platform,
    ...(call.params["retainOnClose"] === true ? { retainOnClose: true } : {}),
    simlockLeaseId: facts.leaseId,
    target: facts.target,
    ttlMs: facts.ttlMs,
    ...replyFacts(reply.reading.result),
  });
  return relay(reply);
}
