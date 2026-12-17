import type { Identity } from "../../auth/index.js";
import { successReply } from "../shared/replies.js";
import { leaseGoneReason, readReply, type RpcRead } from "../shared/rpc.js";
import { asRecord } from "../shared/selectors.js";
import type { FrontContext } from "./context.js";
import { restoreForCommand } from "./heartbeat.js";
import { endSimlockLease } from "./release.js";

interface LostLease {
  readonly call: RpcRead & { readonly kind: "request" };
  readonly leaseId: string;
  readonly leaseMaxTtlMs: number | undefined;
  readonly request: Request;
  readonly response: Response;
  readonly resend: () => Promise<Response>;
}

// why: the agent-device CLI sends no heartbeat before `close`, so after a restart agent-device refuses it for a lease it no longer holds and tells the user to retry, which no retry can follow. A lease allocated with retainOnClose is restored and the close sent again; any other lease is over once simlock's ends, since the session the close names went with the restart.
export async function closeOfLostLease(
  context: FrontContext,
  identity: Identity,
  lost: LostLease,
): Promise<Response | undefined> {
  const { call, leaseId, response } = lost;
  const reading = readReply(await response.clone().text());
  if (leaseGoneReason(reading) !== "LEASE_NOT_FOUND") return undefined;
  const entry = context.map.get(leaseId);
  if (entry?.identity.principal !== identity.principal || entry.endedAt !== undefined) {
    return undefined;
  }
  if (entry.retainOnClose === true) {
    if (identity.scope !== undefined) return undefined;
    const restored = await restoreForCommand(
      context,
      { identity, leaseMaxTtlMs: lost.leaseMaxTtlMs, read: call, request: lost.request },
      entry,
      leaseId,
    );
    return restored ? lost.resend() : undefined;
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
