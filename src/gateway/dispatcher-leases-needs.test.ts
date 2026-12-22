import { describe, expect, it } from "vitest";
import { classifyError } from "../daemon/error-code.js";
import { grantFixture, leaseFixture, ScriptedWorkerClient } from "./test-support.js";
import { harness, session } from "./test-dispatcher.js";
import { connectWorker } from "./test-fleet.js";

describe("GatewayDispatcher: lease.request with needs", () => {
  it("a gateway refuses a lease's bad needs with BAD_REQUEST before any worker is asked", async () => {
    const ask = { model: "iPhone 17", needs: ["push"], noWait: true, platform: "ios" } as const;
    const build = () => {
      const built = harness();
      const client = new ScriptedWorkerClient();
      client.requestLeaseQueue.push({
        grant: grantFixture({ lease: { ...leaseFixture("lse_1", "dev_1"), ownerId: "tok_a" } }),
        kind: "grant",
      });
      built.directory.add("wrk_a", client);
      connectWorker(built.workers, "wrk_a");
      return { ...built, client };
    };
    const agent = session({ principal: "tok_a", role: "agent" });

    const accepted = build();
    await accepted.dispatcher.dispatch("lease.request", ask, agent);
    expect(accepted.client.lastRequestLeaseInput).toMatchObject({ needs: ["push"] });

    const refusals: readonly [string, unknown, string][] = [
      ["none named", [], "needs names 1 to 32 features"],
      ["no such feature", ["location"], 'needs: "location" is not a slim feature'],
      ["twice", ["push", "push"], 'needs names "push" twice'],
    ];
    for (const [label, needs, message] of refusals) {
      const refused = build();
      const error = await refused.dispatcher
        .dispatch("lease.request", { ...ask, needs } as never, agent)
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
      expect(classifyError(error), label).toBe("BAD_REQUEST");
      expect((error as Error).message, label).toContain(message);
      expect(refused.client.lastRequestLeaseInput, label).toBeUndefined();
    }
  });
});
