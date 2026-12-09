import { describe, expect, it } from "vitest";
import { runCli } from "./index.js";
import { fakeClient, outputCapture } from "./test-index.js";

describe("CLI: lease handover", () => {
  it("sends the lease id to the local daemon and prints the secret and the handover, and a missing lease id is a usage error before any connect", async () => {
    const output = outputCapture();
    const sent: string[] = [];
    let connects = 0;
    const environment = output.environmentWith({
      connectAdmin: async () => {
        connects += 1;
        return fakeClient({
          handoverLease: (input) => {
            sent.push(input.leaseId);
            return Promise.resolve({
              secret: "slk_handed",
              handover: { id: "hov_1", leaseId: input.leaseId, createdAt: 5 },
            });
          },
        });
      },
    });

    const code = await runCli(["lease", "handover", "lse_1"], environment);

    expect(code).toBe(0);
    expect(sent).toEqual(["lse_1"]);
    expect(JSON.parse(output.stdout)).toEqual({
      secret: "slk_handed",
      handover: { id: "hov_1", leaseId: "lse_1", createdAt: 5 },
    });

    const bare = outputCapture();
    const missing = await runCli(
      ["lease", "handover"],
      bare.environmentWith({
        connectAdmin: async () => {
          connects += 1;
          return fakeClient();
        },
      }),
    );
    expect(missing).not.toBe(0);
    expect(connects).toBe(1);
    expect(JSON.parse(bare.stderr)).toMatchObject({ error: { code: "USAGE" } });
  });
});
