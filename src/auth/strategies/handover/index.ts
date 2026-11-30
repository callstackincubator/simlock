import { isExpired } from "../../tokens.js";
import type { AuthStrategyDefinition } from "../../strategy.js";

const BEARER_PREFIX = "Bearer ";
const TOKEN_PREFIX = "slk_";
const UNKNOWN_TOKEN = "Unknown bearer token";
const OWNER_TOKEN_PREFIX = "tok_";

export const handoverStrategy: AuthStrategyDefinition = {
  name: "handover",
  enabled: () => true,
  create: (deps) => ({
    authenticate: async ({ headers }) => {
      const header = headers.get("authorization");
      const secret =
        header !== null && header.startsWith(BEARER_PREFIX)
          ? header.slice(BEARER_PREFIX.length).trim()
          : "";
      if (!secret.startsWith(TOKEN_PREFIX)) {
        return { kind: "not-mine", sawCredential: secret !== "" };
      }
      const record = await deps.handovers.verify(secret);
      if (record === undefined) return { kind: "not-mine", sawCredential: true };

      const lease = deps.liveLeases.liveLease(record.leaseId);
      // why: a lease not known yet (a gateway before its workers report) leaves the row, so the agent's retry works once it is.
      if (lease.state === "unknown") return { kind: "rejected", message: UNKNOWN_TOKEN };
      if (lease.state === "ended" || lease.grantedAt !== record.leaseGrantedAt) {
        await deps.handovers.remove(record.id);
        return { kind: "rejected", message: UNKNOWN_TOKEN };
      }

      // why: a token owner's id starts `tok_`; any other owner (a local socket caller, a proxy person) has no token to check.
      let expiresAt: number | undefined;
      if (record.ownerId.startsWith(OWNER_TOKEN_PREFIX)) {
        const owner = await deps.tokens.byId(record.ownerId);
        if (owner === undefined || isExpired(owner, deps.clock.now())) {
          return { kind: "rejected", message: UNKNOWN_TOKEN };
        }
        expiresAt = owner.expiresAt;
      }

      return {
        kind: "identified",
        identity: {
          principal: record.ownerId,
          name: record.id,
          role: "agent",
          via: "handover",
          ambient: false,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          scope: { leaseId: record.leaseId, handoverId: record.id },
        },
      };
    },
  }),
};
