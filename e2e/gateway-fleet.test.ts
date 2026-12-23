import { describe, expect, it } from "vitest";

import {
  mintJoinToken,
  pidsHoldingSocket,
  waitFor,
  withDaemon,
  withHttpDaemon,
} from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";

interface WorkerView {
  readonly id: string;
  readonly label?: string;
  readonly connection: "connected" | "disconnected" | "incompatible";
  readonly drained: boolean;
  readonly capacity?: { readonly ios: { readonly limit: number } };
  readonly catalog: readonly {
    readonly platform: string;
    readonly models: readonly string[];
    readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
    readonly modelAliases: Readonly<Record<string, readonly string[]>>;
    readonly modelClasses: Readonly<Record<string, string>>;
    readonly customModels?: readonly string[];
    readonly images?: readonly {
      readonly runtime: string;
      readonly tag: string;
      readonly abi: string;
    }[];
  }[];
  readonly host?: {
    readonly os: string;
    readonly osVersion: string;
    readonly arch: string;
    readonly tools: readonly {
      readonly platform: string;
      readonly name: string;
      readonly version: string;
      readonly build?: string;
    }[];
  };
}

interface StatusView {
  readonly daemon: { readonly mode: string };
  readonly capacity: { readonly ios: { readonly limit: number } };
  readonly workers?: readonly WorkerView[];
}

async function listWorkers(gateway: TestEnv): Promise<WorkerView[]> {
  const result = await gateway.cli(["worker", "list", "--json"]);
  expect(result.code).toBe(0);
  return (result.json as { workers: WorkerView[] }).workers;
}

async function waitForWorkers(
  gateway: TestEnv,
  predicate: (workers: WorkerView[]) => boolean,
  label: string,
): Promise<WorkerView[]> {
  let workers: WorkerView[] = [];
  await waitFor(
    async () => {
      workers = await listWorkers(gateway);
      return predicate(workers);
    },
    { label, timeout: 30_000 },
  );
  return workers;
}

function iosLimit(worker: WorkerView | undefined): number {
  return worker?.capacity?.ios.limit ?? 0;
}

/** why: The id of the worker an operator would recognize by `label`. Throws rather than degrading
 * to `""`, which would silently turn "no such worker" into a request for one. */
function idOf(workers: readonly WorkerView[], label: string): string {
  const worker = workers.find((candidate) => candidate.label === label);
  if (worker === undefined) throw new Error(`No worker labelled ${label}`);
  return worker.id;
}

function connectionOf(workers: readonly WorkerView[], label: string): string | undefined {
  return workers.find((worker) => worker.label === label)?.connection;
}

function iosModels(json: unknown): readonly string[] {
  const platforms = (json as { platforms: { platform: string; models?: string[] }[] }).platforms;
  return platforms.find((entry) => entry.platform === "ios")?.models ?? [];
}

describe("gateway fleet", () => {
  it("two workers join, status aggregates them, a kill disconnects one, drain flags the other", async () => {
    // why: `driver: "none"`: a gateway starts no drivers and warns about every worker-only key in
    // its config (ADR 0005 §2), so it gets no fake-driver wiring and no capacity seeding.
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));

    const minted = await gateway.cli(["token", "create", "--role", "worker"]);
    expect(minted.code).toBe(0);
    const { secret, token } = minted.json as { secret: string; token: { role: string } };
    expect(token.role).toBe("worker");

    // why: two workers, each with its own SIMLOCK_HOME (so its own instance identity) and its
    // own join token, because a gateway pins a token to the first worker that joins with it.
    const url = `ws://127.0.0.1:${port}`;
    const workerA = await withDaemon({
      configOverrides: { gateway: { label: "worker-a", token: secret, url } },
      // why: Seeded before the daemon starts: the worker reports its catalog as its uplink opens, and
      // a script written afterwards would only reach the gateway on its 30s periodic refresh.
      driverScript: { ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] } },
    });
    const workerB = await withDaemon({
      configOverrides: { gateway: { label: "worker-b", token: await mintJoinToken(gateway), url } },
      driverScript: { ios: { knownModels: ["iPhone 17"], availableOsVersions: ["18.4"] } },
    });

    const joined = await waitForWorkers(
      gateway,
      (workers) =>
        workers.length === 2 &&
        // why: The gateway marks a worker connected before its first refresh builds the view, so
        // "connected" alone can still be a view with no capacity: wait for the capacity too.
        workers.every((worker) => worker.connection === "connected" && iosLimit(worker) > 0),
      "both workers connected to the gateway, each with its capacity",
    );
    expect(joined.map((worker) => worker.label).sort()).toEqual(["worker-a", "worker-b"]);
    expect(new Set(joined.map((worker) => worker.id)).size).toBe(2);

    const status = await gateway.cli(["status", "--json"]);
    expect(status.code).toBe(0);
    const statusView = status.json as StatusView;
    expect(statusView.daemon.mode).toBe("gateway");
    expect(statusView.workers).toHaveLength(2);
    expect(iosLimit(joined[0])).toBeGreaterThan(0);
    expect(statusView.capacity.ios.limit).toBe(iosLimit(joined[0]) + iosLimit(joined[1]));

    await waitFor(
      async () => {
        const models = iosModels((await gateway.cli(["catalog", "--json"])).json);
        return models.includes("iPhone 16") && models.includes("iPhone 17");
      },
      { label: "the gateway's catalog unions both workers", timeout: 30_000 },
    );
    const catalog = await gateway.cli(["catalog", "--json"]);
    const iosCatalog = (
      catalog.json as {
        platforms: { platform: string; modelWorkers?: Record<string, string[]> }[];
      }
    ).platforms.find((entry) => entry.platform === "ios");
    expect(iosCatalog?.modelWorkers?.["iPhone 16"]).toEqual([idOf(joined, "worker-a")]);

    // why: 5. Killing a worker flips its view without anyone polling it: the uplink closing *is* the
    //    signal (ADR 0005 §6). The gateway's own backstop tick is 30s, and this must not need
    //    it -- so a short deadline here is the assertion.
    await workerA.killDaemon();
    const surviving = await waitForWorkers(
      gateway,
      (workers) => connectionOf(workers, "worker-a") === "disconnected",
      "the killed worker's view flipped to disconnected",
    );
    expect(surviving).toHaveLength(2);
    expect(connectionOf(surviving, "worker-b")).toBe("connected");

    const workerBId = idOf(surviving, "worker-b");
    const drain = await gateway.cli(["worker", "drain", workerBId]);
    expect(drain.code).toBe(0);
    expect(drain.json).toEqual({ drained: true, workerId: workerBId });
    expect((await listWorkers(gateway)).find((worker) => worker.id === workerBId)?.drained).toBe(
      true,
    );

    const refused = await gateway.cli(["worker", "remove", workerBId]);
    expect(refused.error?.code).toBe("WORKER_CONNECTED");
    const workerAId = idOf(surviving, "worker-a");
    const removed = await gateway.cli(["worker", "remove", workerAId]);
    expect(removed.code).toBe(0);
    expect(await listWorkers(gateway)).toHaveLength(1);

    const events = await gateway.events();
    const connectedFacts = events.filter((event) => event.event === "worker.connected");
    expect(connectedFacts).toHaveLength(2);

    const held = workerB.cliBackground([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 17",
      "--os",
      "18.4",
      "--agent-id",
      "gw-fleet-c3",
    ]);
    const grant = JSON.parse(await held.firstStdoutLine()) as { lease: { id: string } };

    await waitFor(
      async () => {
        const latest = await gateway.events();
        return latest.some(
          (event) =>
            event.event === "lease.granted" &&
            event.module === "lease-lifecycle" &&
            (event.payload as { leaseId?: string; workerId?: string }).leaseId === grant.lease.id &&
            (event.payload as { workerId?: string }).workerId === workerBId,
        );
      },
      { label: "worker B's own lease.granted republished onto the gateway's bus", timeout: 20_000 },
    );

    held.kill("SIGTERM");
    await held.waitForExit(15_000);

    await workerB.cli(["daemon", "stop"]);
  });

  it("gives a request with a mode that mode on either worker, and a request with none the default of the worker it landed on", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const url = `ws://127.0.0.1:${port}`;
    await withDaemon({
      configOverrides: {
        gateway: { label: "default-full", token: await mintJoinToken(gateway), url },
        ios: { defaultMode: "full" },
      },
      driverScript: {
        ios: {
          availableOsVersions: ["26.0"],
          knownModels: ["iPhone 16"],
          slimmableOsVersions: ["26.0"],
        },
      },
    });
    await withDaemon({
      configOverrides: {
        gateway: { label: "default-slim", token: await mintJoinToken(gateway), url },
        ios: { defaultMode: "slim" },
      },
      driverScript: {
        ios: {
          availableOsVersions: ["26.0"],
          knownModels: ["iPhone 17"],
          slimmableOsVersions: ["26.0"],
        },
      },
    });
    await waitForWorkers(
      gateway,
      (views) =>
        views.length === 2 &&
        views.every((view) => view.connection === "connected" && view.catalog.length > 0),
      "both workers connected with their catalogs",
    );

    const leaseMode = async (device: string, mode: readonly string[]) => {
      const leased = await gateway.cli(
        ["lease", "--platform", "ios", "--device", device, "--detach", ...mode],
        { timeout: 30_000 },
      );
      expect(leased.code, leased.stderr).toBe(0);
      const grant = leased.json as {
        readonly device: { readonly mode: string };
        readonly lease: { readonly id: string; readonly worker?: { readonly label?: string } };
      };
      expect((await gateway.cli(["release", grant.lease.id], { timeout: 30_000 })).code).toBe(0);
      return { mode: grant.device.mode, worker: grant.lease.worker?.label };
    };

    await expect(leaseMode("iPhone 16", [])).resolves.toEqual({
      mode: "full",
      worker: "default-full",
    });
    await expect(leaseMode("iPhone 16", ["--mode", "slim"])).resolves.toEqual({
      mode: "slim",
      worker: "default-full",
    });
    await expect(leaseMode("iPhone 17", [])).resolves.toEqual({
      mode: "slim",
      worker: "default-slim",
    });
    await expect(leaseMode("iPhone 17", ["--mode", "full"])).resolves.toEqual({
      mode: "full",
      worker: "default-slim",
    });
  });

  it("grants --device 'iphone 16 pro' and --device pixel_7 through a gateway by the worker's own names", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const minted = await gateway.cli(["token", "create", "--role", "worker"]);
    const { secret } = minted.json as { secret: string };
    await withDaemon({
      configOverrides: {
        gateway: { label: "worker", token: secret, url: `ws://127.0.0.1:${port}` },
      },
      driverScript: {
        android: {
          availableOsVersions: ["35"],
          knownModels: ["Pixel 7"],
          modelAliases: { "Pixel 7": ["pixel_7"] },
        },
        ios: { availableOsVersions: ["26.0"], knownModels: ["iPhone 16 Pro"] },
      },
    });
    await waitForWorkers(
      gateway,
      (views) =>
        views.length === 1 && views[0]?.connection === "connected" && views[0].catalog.length === 2,
      "the worker connected with both catalogs",
    );

    const lease = async (platform: string, device: string) => {
      const leased = await gateway.cli(
        ["lease", "--platform", platform, "--device", device, "--detach", "--no-wait"],
        { timeout: 30_000 },
      );
      expect(leased.code, leased.stderr).toBe(0);
      const grant = leased.json as {
        readonly device: { readonly spec: { readonly model: string } };
        readonly lease: { readonly id: string };
      };
      expect((await gateway.cli(["release", grant.lease.id], { timeout: 30_000 })).code).toBe(0);
      return grant.device.spec.model;
    };

    await expect(lease("ios", "iphone 16 pro")).resolves.toBe("iPhone 16 Pro");
    await expect(lease("android", "pixel_7")).resolves.toBe("Pixel 7");
  });

  it("a worker says refused with the reason for a wrong token, connected after a good one, leaves connected while the gateway is stopped and is connected again without a restart", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const worker = await withDaemon({
      configOverrides: { gateway: { token: "slk_wrong", url: `ws://127.0.0.1:${port}` } },
    });
    const printed = async (command: readonly string[]): Promise<string> => {
      const status = await worker.cli([...command]);
      expect(status.code, status.stderr).toBe(0);
      return status.stdout;
    };
    const waitForLine = (line: string) =>
      waitFor(async () => (await printed(["status"])).includes(line), {
        label: `simlock status prints ${line}`,
        timeout: 40_000,
      });

    const refused =
      "\nGateway: refused: the gateway does not know this token (HTTP 401); a sign-in proxy in front of the gateway can answer this too\n";
    await waitForLine(refused);
    expect(await printed(["daemon", "status"])).toContain(refused);

    const token = await mintJoinToken(gateway);
    expect((await worker.cli(["config", "set", "gateway.token", token])).code).toBe(0);
    await worker.restartDaemon();
    await waitForLine("\nGateway: connected\n");
    const pids = await pidsHoldingSocket(worker.socketPath);
    expect(pids.length).toBeGreaterThan(0);

    expect((await gateway.cli(["daemon", "stop"])).code).toBe(0);
    await waitFor(async () => !(await printed(["status"])).includes("Gateway: connected"), {
      label: "the worker leaves connected",
      timeout: 20_000,
    });
    await gateway.startDaemon();
    await waitForLine("\nGateway: connected\n");
    expect(await pidsHoldingSocket(worker.socketPath)).toEqual(pids);
  });

  it("pins a join token to the first worker that joins with it, refuses a second worker with it as worker-mismatch, and lists the token with the first worker's id", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const minted = await gateway.cli(["token", "create", "--role", "worker"]);
    const { secret, token } = minted.json as { secret: string; token: { id: string } };
    const uplink = { token: secret, url: `ws://127.0.0.1:${port}` };
    await withDaemon({ configOverrides: { gateway: { ...uplink, label: "first" } } });
    const [first] = await waitForWorkers(
      gateway,
      (workers) => workers.length === 1 && workers[0]?.connection === "connected",
      "the first worker joined",
    );

    await withDaemon({ configOverrides: { gateway: { ...uplink, label: "second" } } });

    let rejected: { reason?: string; workerId?: string; label?: string } | undefined;
    await waitFor(
      async () => {
        rejected = (await gateway.events()).find((event) => event.event === "worker.rejected")
          ?.payload as typeof rejected;
        return rejected !== undefined;
      },
      { label: "the gateway reported the second worker's refused uplink", timeout: 20_000 },
    );
    expect(rejected).toMatchObject({
      label: "second",
      reason: "worker-mismatch",
      workerId: expect.any(String),
    });
    expect(rejected?.workerId).not.toBe(first?.id);
    const listed = await gateway.cli(["token", "list"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect((listed.json as { tokens: unknown[] }).tokens).toEqual([
      expect.objectContaining({ id: token.id, workerId: first?.id }),
    ]);
    expect((await listWorkers(gateway)).map((worker) => [worker.label, worker.connection])).toEqual(
      [["first", "connected"]],
    );
  });

  it("through a gateway, a caller-chosen lease ID comes back with no worker prefix, renews and releases by that ID, and a second request for it is LEASE_ID_TAKEN", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const { secret } = (await gateway.cli(["token", "create", "--role", "worker"])).json as {
      secret: string;
    };
    await withDaemon({
      configOverrides: {
        gateway: { label: "worker", token: secret, url: `ws://127.0.0.1:${port}` },
      },
      driverScript: { ios: { availableOsVersions: ["26.0"], knownModels: ["iPhone 16 Pro"] } },
    });
    await waitForWorkers(
      gateway,
      (views) =>
        views.length === 1 && views[0]?.connection === "connected" && views[0].catalog.length > 0,
      "the worker connected with its catalog",
    );
    const lease = (agentId: string, extra: readonly string[]) =>
      gateway.cli(
        [
          "lease",
          "--platform",
          "ios",
          "--device",
          "iPhone 16 Pro",
          "--agent-id",
          agentId,
          "--detach",
          ...extra,
        ],
        {
          timeout: 30_000,
        },
      );

    const chosen = await lease("agent-a", ["--lease-id", "ad-7f3a"]);
    expect(chosen.code, chosen.stderr).toBe(0);
    expect((chosen.json as { lease: { id: string } }).lease.id).toBe("ad-7f3a");

    const clash = await lease("agent-b", ["--lease-id", "ad-7f3a"]);
    expect(clash.code).toBe(13);
    expect(clash.error).toMatchObject({ code: "LEASE_ID_TAKEN" });

    const renewed = await gateway.cli(["lease", "renew", "ad-7f3a"], { timeout: 30_000 });
    expect(renewed.code, renewed.stderr).toBe(0);
    expect((await gateway.cli(["release", "ad-7f3a"], { timeout: 30_000 })).code).toBe(0);

    const generated = await lease("agent-a", []);
    expect(generated.code, generated.stderr).toBe(0);
    expect((generated.json as { lease: { id: string } }).lease.id).toMatch(/^[^.]+\.lse_/);
  });

  it("refuses a local lease on a joined worker with gateway.localLeases deny with exit 16 and the address to use, and the printed SIMLOCK_URL with an agent token leases a device of that worker", async () => {
    const { env: gateway, port } = await withHttpDaemon((port) => ({
      configOverrides: { http: { host: "127.0.0.1", port } },
      role: "gateway",
      driver: "none",
    }));
    const worker = await withDaemon({
      configOverrides: {
        gateway: {
          label: "closed-worker",
          localLeases: "deny",
          token: await mintJoinToken(gateway),
          url: `ws://127.0.0.1:${port}`,
        },
      },
      driverScript: { ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] } },
    });
    await waitForWorkers(
      gateway,
      (views) =>
        views.length === 1 &&
        views.every((view) => view.connection === "connected" && view.catalog.length > 0),
      "the worker connected with its catalog",
    );
    const lease = ["lease", "--platform", "ios", "--device", "iPhone 16", "--detach"];
    const address = `http://127.0.0.1:${String(port)}`;

    for (const flags of [[], ["--local"]]) {
      const refused = await worker.cli([...flags, ...lease], { timeout: 30_000 });
      expect(refused.code, refused.stderr).toBe(16);
      expect(refused.error).toMatchObject({
        code: "LOCAL_LEASES_DENIED",
        message: expect.stringContaining(`SIMLOCK_URL=${address} `),
      });
    }

    const minted = await gateway.cli(["token", "create", "--role", "agent"]);
    expect(minted.code, minted.stderr).toBe(0);
    const granted = await worker.cli(lease, {
      env: {
        SIMLOCK_TOKEN: (minted.json as { secret: string }).secret,
        SIMLOCK_URL: address,
      },
      timeout: 30_000,
    });
    expect(granted.code, granted.stderr).toBe(0);
    expect((granted.json as { lease: { worker?: { label?: string } } }).lease.worker?.label).toBe(
      "closed-worker",
    );
  }, 120_000);
});
