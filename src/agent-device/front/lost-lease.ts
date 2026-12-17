import type { Identity } from "../../auth/index.js";
import { frontReply, refusal, successReply } from "../shared/replies.js";
import {
  leaseGoneReason,
  methodName,
  readReply,
  responseFrameText,
  type RpcRead,
} from "../shared/rpc.js";
import { asRecord, commandName } from "../shared/selectors.js";
import type { FrontContext } from "./context.js";
import type { HeldView } from "./front-map.js";
import { restoreForCommand } from "./heartbeat.js";
import { endSimlockLease } from "./release.js";

export interface LostLease {
  readonly call: RpcRead & { readonly kind: "request" };
  readonly leaseId: string;
  readonly leaseMaxTtlMs: number | undefined;
  readonly request: Request;
  readonly response: Response;
  readonly resend: () => Promise<Response>;
}

// why: the agent-device CLI sends no heartbeat before these commands (set `L` in its `dist/src/c00m.js`), so after a restart agent-device refuses them for a lease it no longer holds and tells the user to retry, which no retry can follow.
const WITHOUT_HEARTBEAT = new Set(["close", "session"]);

export function sentWithoutHeartbeat(call: LostLease["call"]): boolean {
  const name = commandName(asRecord(call.params)?.["command"]);
  return methodName(call.method) === "command" && name !== undefined && WITHOUT_HEARTBEAT.has(name);
}

export async function answerLostLease(
  context: FrontContext,
  identity: Identity,
  lost: LostLease,
): Promise<Response | undefined> {
  const reading = readReply(responseFrameText(await lost.response.clone().text()));
  if (leaseGoneReason(reading) !== "LEASE_NOT_FOUND") return undefined;
  const entry = context.map.get(lost.leaseId);
  if (entry?.identity.principal !== identity.principal || entry.endedAt !== undefined) {
    return undefined;
  }
  if (commandName(asRecord(lost.call.params)?.["command"]) === "session") {
    await lost.response.body?.cancel();
    return frontReply(
      refusal("agent-device restarted and no longer has this session; run `open`, then try again"),
      lost.call,
    );
  }
  return closeOfLostLease(context, identity, entry, lost);
}

// why: a lease allocated with retainOnClose is restored and the close sent again; any other lease is over once simlock's ends, since the session the close names went with the restart.
async function closeOfLostLease(
  context: FrontContext,
  identity: Identity,
  entry: HeldView,
  lost: LostLease,
): Promise<Response | undefined> {
  const { call, leaseId, response } = lost;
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
