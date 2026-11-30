import type { AuthStrategyDefinition } from "../../strategy.js";

export const handoverStrategy: AuthStrategyDefinition = {
  name: "handover",
  enabled: () => true,
  create: () => ({
    authenticate: async () => ({ kind: "not-mine", sawCredential: false }),
  }),
};
