import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OPERATIONS } from "../../src/contract/operations/index.js";
import { LAST_RELEASE, PROTOCOL_VERSION_RANGE } from "../../src/contract/protocol/index.js";
import { workerProtocolRange } from "../../src/gateway/index.js";
import { NodeIpcTransport } from "../../src/ports/link/index.js";
import { SimlockWire } from "../../src/simlock-client/wire.js";
import { mintJoinToken, waitFor, withHttpDaemon } from "../helpers/index.js";
import type { CliResult } from "../helpers/cli.js";
import { buildOldTree, type OldTree } from "./old-build.js";
import { startOldWorker, type OldWorker } from "./old-worker.js";
import { windowPlan } from "./window.js";

const plan = windowPlan();
const MODEL = "Pixel 8";
const TRAILER_HINT =
  "Add `Fleet-window: broken (<reason>)` to a commit and close the window in\n" +
  "src/contract/protocol/last-release.ts if the break is meant.";

class StepFailed extends Error {
  constructor(
    readonly step: string,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code;
    throw new StepFailed(
      name,
      typeof code === "string" ? code : "FAILED",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function succeeded(result: CliResult): CliResult {
  if (result.code === 0) return result;
  throw Object.assign(new Error(result.error?.message ?? result.stderr.trim()), {
    code: result.error?.code ?? `exit ${String(result.code)}`,
  });
}

interface WorkerView {
  readonly label?: string;
  readonly connection: string;
  readonly catalog: readonly { readonly platform: string; readonly models: readonly string[] }[];
}

describe("fleet window", () => {
  if (!plan.open) {
    it("passes while the record is closed, with a reason on record", () => {
      console.log(`fleet window closed: ${plan.reason}`);
      expect(plan.reason).not.toBe("");
    });
    return;
  }
  const ref = plan.ref;
  let tree: OldTree | undefined;
  let worker: OldWorker | undefined;

  beforeAll(async () => {
    tree = await buildOldTree(ref);
  });
  afterAll(async () => {
    await worker?.stop();
    await tree?.remove();
  });

  it("a gateway built from this branch joins, leases through, execs on and releases a worker built from the oldest recorded release, and asks it for its update state", async () => {
    try {
      const { env: gateway, port } = await withHttpDaemon((free) => ({
        agentId: "fleet-window-agent",
        configOverrides: { http: { enabled: true, host: "127.0.0.1", port: free } },
        role: "gateway",
        driver: "none",
      }));
      if (tree === undefined) throw new Error("the old tree was not built");
      worker = await startOldWorker(tree, {
        label: "old-worker",
        models: [MODEL],
        token: await mintJoinToken(gateway),
        url: `ws://127.0.0.1:${port}`,
      });

      await step("join", async () => {
        let seen: readonly WorkerView[] = [];
        await waitFor(
          async () => {
            const listed = await gateway.cli(["worker", "list", "--json"]);
            if (listed.code !== 0) return false;
            seen = (listed.json as { workers: WorkerView[] }).workers;
            return seen.some(
              (view) =>
                view.label === "old-worker" &&
                view.connection === "connected" &&
                view.catalog.some((entry) => entry.models.includes(MODEL)),
            );
          },
          {
            label: () =>
              `the old worker connected with its catalog; the gateway sees ${JSON.stringify(seen.map((view) => [view.label, view.connection]))}`,
            timeout: 30_000,
          },
        );
      });

      await step("status", async () => {
        succeeded(await gateway.cli(["status", "--json"], { timeout: 30_000 }));
      });

      const leaseId = await step("lease", async () => {
        const leased = succeeded(
          await gateway.cli(["lease", "--platform", "android", "--device", MODEL, "--detach"], {
            timeout: 30_000,
          }),
        );
        const grant = leased.json as { lease: { id: string; worker?: { label?: string } } };
        expect(grant.lease.worker?.label).toBe("old-worker");
        return grant.lease.id;
      });

      await step("exec", async () => {
        const exec = succeeded(
          await gateway.cli(["adb", "--lease", leaseId, "devices"], { timeout: 30_000 }),
        );
        expect((JSON.parse(exec.stdout) as { platform: string }).platform).toBe("android");
      });

      await step("release", async () => {
        succeeded(await gateway.cli(["release", leaseId], { timeout: 30_000 }));
      });

      await step("update query", async () => {
        if (worker === undefined) throw new Error("the old worker was not started");
        const wire = new SimlockWire(await new NodeIpcTransport().connect(worker.socketPath));
        try {
          await wire.hello({
            credential: await worker.adminToken(),
            principal: "fleet-window-agent",
            // why: the range the gateway offers its workers, so the step meets the window the gateway keeps, not the branch's own range.
            protocolRange: workerProtocolRange(LAST_RELEASE, PROTOCOL_VERSION_RANGE),
          });
          const answer = await wire.call("daemon.update", { query: true });
          expect(OPERATIONS["daemon.update"].output.safeParse(answer).success).toBe(true);
        } finally {
          await wire.close();
        }
      });
    } catch (error: unknown) {
      if (!(error instanceof StepFailed)) throw error;
      const report =
        `fleet window: a gateway built from this branch and a worker from ${ref}\n` +
        `  ✗ ${error.step}: ${error.code}: ${error.message}\n${TRAILER_HINT}`;
      console.error(report);
      throw new Error(report);
    }
  });
});
