import { describe, expect, it } from "vitest";

import { mintJoinToken, waitFor, withDaemon, withHttpDaemon } from "./helpers/index.js";
import type { CliResult, TestEnv } from "./helpers/index.js";
import type { FakeDriverScript } from "./fake-driver/types.js";

const FAST = { timeout: 20_000 };
const EXIT_NO_CAPACITY = 11;

interface WorkerView {
  readonly id: string;
  readonly label?: string;
  readonly connection: string;
  readonly catalog: readonly unknown[];
}

async function startGateway() {
  const { env: gateway, port } = await withHttpDaemon((port) => ({
    configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
    role: "gateway",
    driver: "none",
  }));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    gateway,
    join: async (
      label: string,
      script: FakeDriverScript,
      extraConfig: Record<string, unknown> = {},
    ) =>
      // why: Seeded before the daemon starts: a worker reports its catalog as its uplink opens.
      withDaemon({
        configOverrides: {
          gateway: { label, token: await mintJoinToken(gateway), url: `ws://127.0.0.1:${port}` },
          ...extraConfig,
        },
        driverScript: script,
        fakeDriverPlatforms: ["ios"],
      }),
  };
}

async function workersOf(gateway: TestEnv): Promise<WorkerView[]> {
  const listed = await gateway.cli(["worker", "list", "--json"]);
  expect(listed.code).toBe(0);
  return (listed.json as { workers: WorkerView[] }).workers;
}

async function waitForWorkers(
  gateway: TestEnv,
  labels: readonly string[],
): Promise<Record<string, string>> {
  let ids: Record<string, string> = {};
  await waitFor(
    async () => {
      const workers = await workersOf(gateway);
      const ready = labels.map((label) =>
        workers.find(
          (worker) =>
            worker.label === label &&
            worker.connection === "connected" &&
            worker.catalog.length > 0,
        ),
      );
      if (ready.some((worker) => worker === undefined)) return false;
      ids = Object.fromEntries(ready.map((worker) => [worker?.label ?? "", worker?.id ?? ""]));
      return true;
    },
    { label: `workers ${labels.join(", ")} connected with their catalogs`, timeout: 30_000 },
  );
  return ids;
}

const IPHONE_17 = { availableOsVersions: ["26.0"], knownModels: ["iPhone 17"] };

function lease(
  gateway: TestEnv,
  agent: string,
  device: string,
  extra: readonly string[] = [],
): Promise<CliResult> {
  return gateway.cli(
    [
      "lease",
      "--platform",
      "ios",
      "--device",
      device,
      "--os",
      "26.0",
      "--agent-id",
      agent,
      ...extra,
    ],
    FAST,
  );
}

function expectFailure(result: CliResult, code: string, exit: number): void {
  expect(result.error, result.stderr).toMatchObject({ code });
  expect(result.code).toBe(exit);
}

describe("a gateway fails a request no worker can serve at once", () => {
  it("fails the HTTP POST of a request no worker can serve, with allowDownload too", async () => {
    const { baseUrl, gateway, join } = await startGateway();
    await join("worker-a", { ios: IPHONE_17 });
    await waitForWorkers(gateway, ["worker-a"]);
    const minted = await gateway.cli(["token", "create", "--role", "agent"]);
    const headers = {
      authorization: `Bearer ${(minted.json as { secret: string }).secret}`,
      "content-type": "application/json",
    };

    const response = await fetch(`${baseUrl}/v1/lease-requests`, {
      body: JSON.stringify({
        allowDownload: true,
        device: "iPhone 99",
        os: "26.0",
        platform: "ios",
      }),
      headers,
      method: "POST",
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "UNKNOWN_MODEL" } });
  });

  it.each([
    [
      "drained",
      (gateway: TestEnv, _worker: TestEnv, id: string) => gateway.cli(["worker", "drain", id]),
    ],
    ["disconnects", (_gateway: TestEnv, worker: TestEnv) => worker.killDaemon()],
  ] as const)(
    "fails a request waiting for a busy worker with NO_CAPACITY when that worker, the only one able to serve it, %s",
    async (_change, change) => {
      const { gateway, join } = await startGateway();
      const worker = await join(
        "worker-a",
        { ios: IPHONE_17 },
        { limits: { ios: { maxDevices: 1, maxRunning: 1 }, maxRunning: 1 } },
      );
      const ids = await waitForWorkers(gateway, ["worker-a"]);
      const held = await lease(gateway, "agent-holder", "iPhone 17", ["--detach"]);
      expect(held.code, held.stderr).toBe(0);

      const waiting = gateway.cliBackground([
        "lease",
        "--platform",
        "ios",
        "--device",
        "iPhone 17",
        "--os",
        "26.0",
        "--agent-id",
        "agent-waiting",
      ]);
      await waitFor(
        () =>
          waiting
            .progressEvents()
            .some((event) => (event as { stage?: string } | null)?.stage === "queued"),
        { label: "the second request queued behind the busy worker", timeout: 20_000 },
      );

      await change(gateway, worker, ids["worker-a"] ?? "");

      const outcome = await waiting.waitForExit(20_000);
      expectFailure(outcome, "NO_CAPACITY", EXIT_NO_CAPACITY);
    },
  );
});
