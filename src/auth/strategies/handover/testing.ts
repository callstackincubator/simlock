import { FakeClock, FakeKeySetFetcher, NoopLogger } from "../../../ports/index.js";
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
                ownerId: "tok_owner",
                createdAt: 1,
              }
            : undefined,
        remove: async () => undefined,
      },
      liveLeases: {
        liveLease: () => ({ state: "live", ownerId: "tok_owner", grantedAt: 5 }),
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
