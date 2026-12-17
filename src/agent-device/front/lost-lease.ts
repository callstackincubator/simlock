import type { Identity } from "../../auth/index.js";
import { successReply } from "../shared/replies.js";
import { leaseGoneReason, readReply, type RpcRead } from "../shared/rpc.js";
import { asRecord } from "../shared/selectors.js";
import type { FrontContext } from "./context.js";
import { endSimlockLease } from "./release.js";

type Call = RpcRead & { readonly kind: "request" };

// why: the agent-device CLI sends no heartbeat before `close`, so after a restart agent-device refuses it for a lease it no longer holds and tells the user to retry, which no retry can follow; the session the close names is gone with the restart, so the close is done once simlock's lease ends.
export async function closeOfLostLease(
  context: FrontContext,
  identity: Identity,
  { call, leaseId, response }: { call: Call; leaseId: string; response: Response },
): Promise<Response | undefined> {
  const reading = readReply(await response.clone().text());
  if (leaseGoneReason(reading) !== "LEASE_NOT_FOUND") return undefined;
  const entry = context.map.get(leaseId);
  if (entry?.identity.principal !== identity.principal || entry.endedAt !== undefined) {
    return undefined;
  }
  await response.body?.cancel();
  await endSimlockLease(context, identity, leaseId);
  const session = asRecord(call.params)?.["session"];
  return successReply(
    {
      ...(typeof session === "string" ? { session } : {}),
      endedLeases: [{ leaseId, outcome: "released" }],
    },
    call,
  );
}
