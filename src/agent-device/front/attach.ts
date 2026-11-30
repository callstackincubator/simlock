import { frontReply, leaseEndedByHost, refusal } from "../shared/replies.js";
import { leaseCallFields, leaseIdOf } from "../shared/rpc.js";
import { forwardedBody, holderReply, refusalFor, type AllocateArguments } from "./allocate.js";
import { exchange, leaseCall, relay, unreachableReply, type FrontContext } from "./context.js";

// why: a handover credential names its lease, so `open` leases nothing: agent-device opens its own lease, under the id the CLI made up, on the handed-over lease's device, and the map keeps both ids.
export async function attach(
  context: FrontContext,
  { request, identity, call }: AllocateArguments,
): Promise<Response> {
  const refused = refusalFor(call.params, false);
  if (refused !== undefined) return frontReply(refused, call);
  const leaseId = leaseIdOf(leaseCallFields(call.params).leaseId) as string;
  if (context.map.liveOf(identity).length > 0) {
    return frontReply(
      refusal(
        `refused: lease ${identity.scope?.leaseId} is already open in agent-device; close it first`,
      ),
      call,
    );
  }
  const facts = context.link.attachedLease?.(identity);
  if (facts === undefined) return frontReply(leaseEndedByHost(), call);
  const holder = await context.link.status(leaseId, identity);
  if (holder.state !== "running" || holder.leaseMaxTtlMs === undefined) {
    return frontReply(holderReply(holder), call);
  }
  const forwarded = new Request(request.url, {
    body: JSON.stringify(forwardedBody(call, facts, facts.address, holder.leaseMaxTtlMs)),
    headers: leaseCall(request, "agent_device.lease.allocate", {}, null).headers,
    method: "POST",
  });
  const reply = await exchange(context, forwarded, identity, "allocate", leaseId);
  if (reply.reading.kind !== "success") {
    return reply.response === undefined
      ? unreachableReply(reply, call, "agent-device did not answer the allocate")
      : relay(reply);
  }
  context.map.add(leaseId, {
    address: facts.address,
    bootTarget: facts.target,
    deadline: facts.ttlDeadline,
    identity,
    model: facts.model,
    physical: facts.physical === true,
    platform: facts.platform,
    simlockLeaseId: facts.leaseId,
    target: facts.target,
    ttlMs: facts.ttlMs,
  });
  return relay(reply);
}
