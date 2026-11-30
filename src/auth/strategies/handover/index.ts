import type { AuthStrategyDefinition } from "../../strategy.js";

const BEARER_PREFIX = "Bearer ";
const TOKEN_PREFIX = "slk_";
const UNKNOWN_TOKEN = "Unknown bearer token";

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

      return {
        kind: "identified",
        identity: {
          principal: record.ownerId,
          name: record.id,
          role: "agent",
          via: "handover",
          ambient: false,
          scope: { leaseId: record.leaseId, handoverId: record.id },
        },
      };
    },
  }),
};
