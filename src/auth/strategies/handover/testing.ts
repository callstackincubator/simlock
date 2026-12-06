import { FakeClock } from "../../../ports/clock/index.js";
import { FakeKeySetFetcher } from "../../../ports/keys/index.js";
import { NoopLogger } from "../../../ports/logging/index.js";
import type { AuthConfig, AuthDeps } from "../../strategy.js";

const config: AuthConfig = { enabled: true, host: "127.0.0.1", port: 4700 };

export const handoverFixture = {
  deps(): AuthDeps {
    return {
      config,
      tokens: { verify: async () => undefined, byId: async () => undefined },
      handovers: {
        verify: async (secret) =>
          secret === "slk_handover"
            ? {
                id: "hov_good",
                hash: "unused",
                leaseId: "L1",
                leaseGrantedAt: 5,
                ownerId: "agent-1",
                createdAt: 1,
              }
            : undefined,
        remove: async () => undefined,
      },
      liveLeases: {
        liveLease: () => ({ state: "live", ownerId: "agent-1", grantedAt: 5 }),
      },
      clock: new FakeClock(1_000),
      logger: new NoopLogger(),
      keySetFetcher: new FakeKeySetFetcher(),
    };
  },
  goodRequest(): { headers: Headers } {
    return { headers: new Headers({ authorization: "Bearer slk_handover" }) };
  },
};
