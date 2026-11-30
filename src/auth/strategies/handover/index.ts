import type { HandoverRecord } from "../../handover-store.js";
import type { AuthDeps, AuthStrategyDefinition, StrategyAnswer } from "../../strategy.js";
import { isExpired } from "../../tokens.js";

const BEARER_PREFIX = "Bearer ";
const TOKEN_PREFIX = "slk_";
const UNKNOWN_TOKEN = "Unknown bearer token";
const OWNER_TOKEN_PREFIX = "tok_";

const refused: StrategyAnswer = { kind: "rejected", message: UNKNOWN_TOKEN };

function bearerSecret(headers: Headers): string {
  const header = headers.get("authorization");
  return header !== null && header.startsWith(BEARER_PREFIX)
    ? header.slice(BEARER_PREFIX.length).trim()
    : "";
}

// why: a lease not known yet (a gateway before its workers report) keeps the row, so the agent's retry works once it is known; an ended or regranted lease deletes it.
async function leaseIsLive(deps: AuthDeps, record: HandoverRecord): Promise<boolean> {
  const lease = deps.liveLeases.liveLease(record.leaseId);
  if (lease.state === "unknown") return false;
  if (lease.state === "live" && lease.grantedAt === record.leaseGrantedAt) return true;
  await deps.handovers.remove(record.id);
  return false;
}

// why: a token owner's id starts `tok_`; any other owner (a local socket caller, a proxy person) has no token to check.
async function ownerExpiry(
  deps: AuthDeps,
  ownerId: string,
): Promise<{ readonly alive: boolean; readonly expiresAt?: number }> {
  if (!ownerId.startsWith(OWNER_TOKEN_PREFIX)) return { alive: true };
  const owner = await deps.tokens.byId(ownerId);
  if (owner === undefined || isExpired(owner, deps.clock.now())) return { alive: false };
  return owner.expiresAt === undefined
    ? { alive: true }
    : { alive: true, expiresAt: owner.expiresAt };
}

export const handoverStrategy: AuthStrategyDefinition = {
  name: "handover",
  enabled: () => true,
  create: (deps) => ({
    authenticate: async ({ headers }) => {
      const secret = bearerSecret(headers);
      if (!secret.startsWith(TOKEN_PREFIX)) {
        return { kind: "not-mine", sawCredential: secret !== "" };
      }
      const record = await deps.handovers.verify(secret);
      if (record === undefined) return { kind: "not-mine", sawCredential: true };
      if (!(await leaseIsLive(deps, record))) return refused;
      const owner = await ownerExpiry(deps, record.ownerId);
      if (!owner.alive) return refused;

      return {
        kind: "identified",
        identity: {
          principal: record.ownerId,
          name: record.id,
          role: "agent",
          via: "handover",
          ambient: false,
          ...(owner.expiresAt === undefined ? {} : { expiresAt: owner.expiresAt }),
          scope: {
            leaseId: record.leaseId,
            handoverId: record.id,
            grantedAt: record.leaseGrantedAt,
          },
        },
      };
    },
  }),
};
