/**
 * why: ADR 0005 §35's one e2e test: "two fake-driver workers and a gateway in one process tree and
 * leases through the gateway". A real gateway daemon and two real worker daemons (each with a
 * `FakeDriver` instead of real simulator tooling), joined over a real WebSocket uplink on
 * loopback -- not the in-memory uplink port `service.test.ts`/`worker-link.test.ts` script,
 * because the point of *this* test is that the whole stack (uplink listener, worker's own
 * `GatewayUplink`, the fleet queue, routing, and `device.exec` forwarding) works together, not
 * any one piece of it in isolation.
 *
 * Two workers, not one, and with disjoint catalogs (`knownModels`): the smoke test this is meant
 * to catch is "the gateway leased a device on the *wrong* machine", which one worker cannot
 * exercise (see `fleet-coordinator.test.ts`'s own two-worker tests for the pass-over and
 * dispatch-race cases this file does not re-prove).
 *
 * A fixed port, matching `main-stop.test.ts`'s own real-HTTP tests (`describe("startDaemon HTTP
 * gateway bind failure")`) rather than a dynamically-chosen one: the worker's `gateway.url` has
 * to be known before that worker's daemon is constructed, and this codebase's other real-socket
 * tests already accept a fixed port's small collision risk over that chicken-and-egg problem.
 *
 * Traps doc: this suite starts real child processes (`device.exec`'s target) and real sockets,
 * so it can flake under CPU contention alongside an unrelated file's own suite -- re-run this
 * file alone before treating a failure here as a real regression.
 */
import { NoProcessRunner, hostFakes } from "../test-support/host-fakes.js";
import { createHmac } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startOnFreePort } from "../test-support/loopback-port.js";
import type { ProtocolRange } from "../contract/protocol/index.js";
import type { AlertDestination } from "../core/config/index.js";
import type { PassthroughCommand } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import { type Filesystem, MemoryFilesystem, NodeFilesystem } from "../ports/filesystem/index.js";
import {
  type IpcConnector,
  type IpcListenerFactory,
  NodeIpcTransport,
} from "../ports/link/index.js";
import {
  type NpmCli,
  FakeNpmCli,
  FakeUpdaterLauncher,
  resolveDaemonSocketPath,
} from "../ports/service/index.js";
import { FakeDirectoryAccessReader, FakeHostInfo } from "../ports/host/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { NodeProcessRunner } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { type Clock, FakeClock, SystemClock } from "../ports/clock/index.js";
import { FakeWebhookPoster } from "../ports/http/testing.js";
import { connectSimlockAdmin } from "../admin/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import { noRegistry } from "./test-main.js";
import type { DaemonServer } from "./server.js";
import { removeDirectory } from "../test-support/remove-directory.js";

function passthroughOptions(command: PassthroughCommand): object {
  return { passthrough: () => command, passthroughTools: ["adb"] };
}

/**
 * why: Binds an ephemeral loopback port and releases it. A fixed port fails whenever two runs of
 * this file overlap -- two worktrees running the suite at once, or Stryker's parallel runners
 * -- with an `EADDRINUSE` that has nothing to do with the code under test.
 */
const GATEWAY_HOST = { arch: "x64", os: "Linux", osVersion: "6.8.0" };
/** why: Picked by `startGateway`/`startRestartableGateway` just before each gateway listens, so the
 * port is free for as short a time as possible; the restart test reuses its own port across
 * the restart. */
let gatewayPort = 0;
let restartGatewayPort = 0;
const gatewayUrl = (): string => `ws://127.0.0.1:${gatewayPort}`;
const restartGatewayUrl = (): string => `ws://127.0.0.1:${restartGatewayPort}`;

function adminSession(): DispatchSession {
  return {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "test-operator",
    role: "admin",
  };
}

function agentSession(overrides: Partial<DispatchSession> = {}): DispatchSession {
  return {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "fleet-agent-1",
    role: "agent",
    ...overrides,
  };
}

/**
 * why: C3 (round 1 review, #119): `connection === "connected"` alone does not mean a worker's view is
 * usable. `WorkerLink#start` (`worker-link.ts`) calls `registry.connected(...)` *before*
 * `events.subscribe` and before the first `refresh({ includeCatalog: true })` lands, so there is
 * a real window in which a worker reports `connected` while its view still carries an empty
 * `catalog` and an `undefined` `capacity` -- either of which makes routing drop it (`can-serve` for
 * the catalog, `takes-requests` for the capacity).
 * Reproduced 7/10 under load (8 `yes` processes on a 4-core box). Gate on the view actually
 * being able to serve `model`, not merely on the connection flag, so a `lease.request` right
 * after this wait never races that window into a spurious `No worker in the fleet can currently
 * serve this request`.
 */
function workerServes(
  workers: readonly {
    readonly connection: string;
    readonly capacity?: unknown;
    readonly catalog?: readonly { readonly models: readonly string[] }[] | undefined;
  }[],
  model: string,
): boolean {
  return workers.some(
    (worker) =>
      worker.connection === "connected" &&
      worker.capacity !== undefined &&
      worker.catalog?.some((entry) => entry.models.includes(model)) === true,
  );
}

describe("gateway fleet smoke (ADR 0005 §35)", () => {
  const daemons: DaemonServer[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop("test")));
    // why: worker-b's directory stays busy on Windows for a few seconds after its daemon stopped (a leftover handle nobody could name), longer than `removeDirectory` waits, so the removal is tried again until it goes through, for less than the hook's own 30 s so a handle that stays held fails with the removal's own error.
    await Promise.all(
      directories
        .splice(0)
        .map((directory) =>
          vi.waitFor(() => removeDirectory(directory), { interval: 250, timeout: 25_000 }),
        ),
    );
  }, 30_000);

  async function startGateway(
    alerts: {
      admission?: readonly string[];
      downloads?: { readonly policy: "never" | "workers" };
      destinations?: readonly AlertDestination[];
      poster?: FakeWebhookPoster;
    } = {},
    extra: Partial<StartDaemonOptions> = {},
  ): Promise<DaemonServer> {
    const directory = await mkdtemp(join(tmpdir(), "simlock-e2e-gateway-"));
    directories.push(directory);
    const { port: picked, started: daemon } = await startOnFreePort(async (port) =>
      startDaemon({
        hostLoadProbe: null,
        configOverrides: {
          http: { enabled: true, host: "127.0.0.1", port },
          ...(alerts.destinations === undefined &&
          alerts.admission === undefined &&
          alerts.downloads === undefined
            ? {}
            : {
                gateway: {
                  ...(alerts.destinations === undefined
                    ? {}
                    : { alerts: { destinations: alerts.destinations } }),
                  ...(alerts.admission === undefined
                    ? {}
                    : { admission: { command: alerts.admission } }),
                  ...(alerts.downloads === undefined ? {} : { downloads: alerts.downloads }),
                },
              }),
        },
        role: "gateway",
        dataDirectory: directory,
        // why: on Windows the daemon reads the data directory's ACL through the process runner, which a scripted one refuses.
        directoryAccess: new FakeDirectoryAccessReader({
          entries: [],
          user: "S-1-5-21-1-2-3-1001",
        }),
        filesystem: new MemoryFilesystem(),
        hostInfo: new FakeHostInfo(GATEWAY_HOST),
        processRunner: new NoProcessRunner(),
        logger: new NoopLogger(),
        version: "1.0.0-e2e",
        ...(alerts.poster === undefined ? {} : { webhookPoster: alerts.poster }),
        ...extra,
      }),
    );
    gatewayPort = picked;
    daemons.push(daemon);
    return daemon;
  }

  /**
   * why: #119: a gateway that can be stopped and started again *as the same gateway* -- the same
   * `SIMLOCK_HOME` directory and the same `Filesystem` instance backing it, which is what
   * `instance.json` and the `tokens` and `drained_workers` tables of `state.db` actually persisting across the restart depends
   * on (ADR §30, §8a). `startGateway` above deliberately hands each call a fresh
   * `MemoryFilesystem`, which is right for a test that starts one gateway once; this one needs
   * the state to survive the restart it is about to perform.
   */
  async function startRestartableGateway(): Promise<{
    daemon: DaemonServer;
    filesystem: Filesystem;
    directory: string;
  }> {
    const directory = await mkdtemp(join(tmpdir(), "simlock-e2e-gateway-restart-"));
    directories.push(directory);
    const filesystem = new MemoryFilesystem();
    const { port: picked, started: daemon } = await startOnFreePort(async (port) =>
      startDaemon({
        ...hostFakes(),
        configOverrides: {
          http: { enabled: true, host: "127.0.0.1", port },
        },
        role: "gateway",
        dataDirectory: directory,
        filesystem,
        logger: new NoopLogger(),
        version: "1.0.0-e2e",
      }),
    );
    restartGatewayPort = picked;
    daemons.push(daemon);
    return { daemon, filesystem, directory };
  }

  // fallow-ignore-next-line complexity -- one test harness builder; each option is a plain pass-through to the daemon.
  async function startWorker(options: {
    readonly label: string;
    readonly model: string;
    readonly token: string;
    readonly stdout: string;
    readonly gatewayUrl?: string;
    /**
     * why: C1 (round 1 review, #119): reuse an already-`mkdtemp`'d directory and its `Filesystem`
     * instead of minting fresh ones -- what restarting *this same worker machine* after an
     * outage needs, so its `instance.json` (and therefore the `workerId` the gateway already
     * knows) survives the restart, exactly as `startRestartableGateway` reuses the gateway's own
     * directory and filesystem below. Omit for a worker that starts once and is never restarted.
     */
    readonly existing?: { readonly filesystem: Filesystem; readonly directory: string };
    readonly ipc?: IpcConnector & IpcListenerFactory;
    readonly alerts?: { destinations: readonly AlertDestination[]; poster: FakeWebhookPoster };
    readonly onDriver?: (driver: FakeDriver) => void;
    /** why: a worker on another protocol range is the gateway's `incompatible` worker. */
    readonly protocolVersion?: ProtocolRange;
    readonly npm?: NpmCli;
    /** why: a worker that runs a real command runs it in its lease folder, which has to exist on disk. */
    readonly realFilesystem?: boolean;
    /** why: holds the gateway's first catalog read open, so a view shows `connected` before it lists the worker's model. */
    readonly catalogLatencyMs?: number;
    readonly clock?: Clock;
  }): Promise<{ daemon: DaemonServer; filesystem: Filesystem; directory: string }> {
    const directory =
      options.existing?.directory ??
      (await mkdtemp(join(tmpdir(), `simlock-e2e-${options.label}-`)));
    if (options.existing === undefined) directories.push(directory);
    const filesystem =
      options.existing?.filesystem ??
      (options.realFilesystem === true ? new NodeFilesystem() : new MemoryFilesystem());
    const driver = new FakeDriver({
      availableOsVersions: ["18.0"],
      // why: a real command, so `device.exec` proves a real child process actually ran on
      // *this* worker: it prints which worker answered and exits with a distinguishing
      // code, both asserted below.
      ...passthroughOptions({
        args: ["-e", `process.stdout.write(${JSON.stringify(options.stdout)}); process.exit(7);`],
        command: process.execPath,
        env: {},
      }),
      clock: new SystemClock(),
      knownModels: [options.model],
      ...(options.catalogLatencyMs === undefined
        ? {}
        : { latencyMs: { listCatalog: options.catalogLatencyMs } }),
      platform: "android",
    });
    options.onDriver?.(driver);
    const daemon = await startDaemon({
      ...hostFakes(),
      // why: `device.exec` runs a real child process on this worker; with fseventsd off below, it is the only one.
      processRunner: new NodeProcessRunner(),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      configOverrides: {
        capabilities: { fseventsd: { enabled: false } },
        gateway: {
          url: options.gatewayUrl ?? gatewayUrl(),
          token: options.token,
          label: options.label,
          ...(options.alerts === undefined
            ? {}
            : { alerts: { destinations: options.alerts.destinations } }),
        },
      },
      dataDirectory: directory,
      deviceDataTables: fakeDeviceDataTables,
      drivers: [driver],
      filesystem,
      ...(options.ipc === undefined ? {} : { ipc: options.ipc }),
      logger: new NoopLogger(),
      npm: options.npm ?? noRegistry(),
      ...(options.protocolVersion === undefined
        ? {}
        : { protocolVersion: options.protocolVersion }),
      version: "1.0.0-e2e",
      ...(options.alerts === undefined ? {} : { webhookPoster: options.alerts.poster }),
    });
    daemons.push(daemon);
    return { daemon, directory, filesystem };
  }

  it("worker.update reaches an incompatible worker with the frozen daemon.update and shows its answer", async () => {
    const gateway = await startGateway();
    const { secret: token } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "old-worker" },
      adminSession(),
    );
    await startWorker({
      label: "old-worker",
      model: "Pixel-A",
      // why: a version already on npm's latest answers `upToDate`, so no install runs in this test.
      npm: new FakeNpmCli({ view: [{ ok: true, output: "0.4.0" }] }),
      protocolVersion: { max: 55, min: 55 },
      stdout: "old",
      token,
    });
    const incompatible = await vi.waitFor(
      async () => {
        const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
        const found = workers.find((worker) => worker.connection === "incompatible");
        if (found === undefined) throw new Error("the old worker never showed incompatible");
        return found;
      },
      { timeout: 15_000 },
    );

    const answer = await gateway.dispatch(
      "worker.update",
      { workerId: incompatible.id },
      adminSession(),
    );

    expect(answer).toMatchObject({ started: false, upToDate: true, workerId: incompatible.id });
    const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
    expect(workers.find((worker) => worker.id === incompatible.id)).toMatchObject({
      connection: "incompatible",
      latestVersion: "0.4.0",
      update: null,
    });
  });

  it("daemon.update on a gateway goes straight to installing with fleet leases held, and its status.get shows it", async () => {
    const launcher = new FakeUpdaterLauncher();
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/opt/simlock");
    const gateway = await startGateway(
      {},
      {
        filesystem,
        npm: new FakeNpmCli({
          globalRoot: [{ ok: true, output: "/opt" }],
          view: [{ ok: true, output: "2.0.0" }],
        }),
        updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
      },
    );
    const { secret: token } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    await startWorker({ label: "worker-a", model: "Pixel-A", stdout: "a", token });
    await vi.waitFor(async () => {
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(workerServes(workers, "Pixel-A")).toBe(true);
    });
    await gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", noWait: true, platform: "android" },
      agentSession(),
    );

    const answer = await gateway.dispatch("daemon.update", {}, adminSession());

    const installing = { forced: false, from: "1.0.0-e2e", stage: "installing", to: "2.0.0" };
    expect(answer).toMatchObject({ resolved: "2.0.0", started: true, update: installing });
    expect(launcher.launches).toMatchObject([{ from: "1.0.0-e2e", role: "gateway", to: "2.0.0" }]);
    const status = await gateway.dispatch("status.get", {}, adminSession());
    expect(status.daemon.update).toMatchObject(installing);
  });

  it("a gateway configured with gateway.admission.command asks that command about a new request and refuses it when the command denies", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: { args: ["/etc/simlock/policy.ts"], command: "bun" },
        result: { code: 0, stderr: "", stdout: '{"deny":"budget used"}' },
      },
    ]);
    const gateway = await startGateway(
      { admission: ["bun", "/etc/simlock/policy.ts"] },
      { processRunner: runner },
    );

    await expect(
      gateway.dispatch(
        "lease.request",
        { model: "Pixel-B", platform: "android", noWait: true },
        agentSession(),
      ),
    ).rejects.toMatchObject({ code: "ADMISSION_DENIED" });
    expect(runner.calls).toHaveLength(1);
  });

  it("a gateway refuses a lease that asks to download a runtime, naming the policy, unless gateway.downloads is workers", async () => {
    const request = {
      allowDownload: true,
      model: "Pixel-A",
      osVersion: "99",
      platform: "android",
    } as const;
    const refusedByPolicy = {
      code: "RUNTIME_MISSING",
      details: { reason: "gateway-policy" },
      message: expect.stringContaining("this gateway does not let lease requests start installs"),
    };
    const outcomes = [];
    for (const downloads of [undefined, { policy: "workers" } as const]) {
      const gateway = await startGateway(downloads === undefined ? {} : { downloads });
      const { secret: token } = await gateway.dispatch(
        "token.create",
        { role: "worker", label: "worker-a" },
        adminSession(),
      );
      await startWorker({ label: "worker-a", model: "Pixel-A", token, stdout: "" });
      await vi.waitFor(async () => {
        const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
        expect(workerServes(workers, "Pixel-A")).toBe(true);
      });
      outcomes.push(
        await gateway
          .dispatch("lease.request", { ...request, noWait: true }, agentSession())
          .catch((caught: unknown) => caught),
      );
    }

    expect(outcomes[0]).toMatchObject(refusedByPolicy);
    expect(outcomes[1]).toMatchObject({ code: "RUNTIME_MISSING", details: { reason: "no-wait" } });
  });

  it("emits queue.changed once when the gateway has started, with depth 0, and no capacity.changed of its own", async () => {
    const gateway = await startGateway();

    const events = (await gateway.dispatch("events.replay", {}, adminSession())) as Array<{
      readonly event: string;
      readonly payload: unknown;
    }>;

    expect(events.filter((entry) => entry.event === "queue.changed")).toMatchObject([
      { payload: { depth: 0 } },
    ]);
    expect(events.some((entry) => entry.event === "capacity.changed")).toBe(false);
  });

  it("leases a device on the right worker and execs a real command against it through the gateway", async () => {
    const gateway = await startGateway();
    const { secret: tokenA } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    const { secret: tokenB } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-b" },
      adminSession(),
    );

    await startWorker({
      label: "worker-a",
      model: "Pixel-A",
      token: tokenA,
      stdout: "hello-from-a",
    });
    const workerB = await startWorker({
      label: "worker-b",
      model: "Pixel-B",
      token: tokenB,
      stdout: "hello-from-b",
      realFilesystem: true,
    });

    // why: Both uplinks dial on their own schedule outside `startDaemon`'s own returned promise
    // (`worker-composition.ts` fires `gatewayUplink.start()` without awaiting it) -- wait for the gateway to
    // actually see both usably (C3, round 1 review) before leasing, not merely `connected`.
    await vi.waitFor(async () => {
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(workerServes(workers, "Pixel-A")).toBe(true);
      expect(workerServes(workers, "Pixel-B")).toBe(true);
    });

    // why: The gateway's own host: the machine it runs on, and no tools, since it runs no drivers.
    const status = await gateway.dispatch("status.get", {}, agentSession());
    expect(status.host).toEqual({
      ...GATEWAY_HOST,
      install: expect.stringMatching(/^[0-9a-f]{16}$/),
      tools: [],
    });

    const grant = await gateway.dispatch(
      "lease.request",
      { model: "Pixel-B", platform: "android", noWait: true },
      agentSession(),
    );

    expect(grant.lease.worker?.label).toBe("worker-b");
    expect(grant.lease.id.startsWith(`${grant.lease.worker?.id}.`)).toBe(true);

    const chunks: (string | Uint8Array)[] = [];
    const result = await gateway.dispatch(
      "device.exec",
      { args: [], leaseId: grant.lease.id, tool: "adb" },
      agentSession({
        onOutput: (_stream, chunk) => {
          chunks.push(chunk);
        },
      }),
    );

    expect(result.exitCode).toBe(7);
    expect(chunks.join("")).toBe("hello-from-b");

    await gateway.dispatch("lease.release", { leaseId: grant.lease.id }, agentSession());

    // why: the lease's folder is removed after `lease.release` answers, and Windows refuses to remove the
    // worker's directory while that removal is still running, so the test waits for it.
    await vi.waitFor(async () => {
      expect(await readdir(join(workerB.directory, "lease-files"))).toEqual([]);
    });
  }, 30_000);

  it("a gateway makes a handover credential for a lease on a worker, honours it over HTTP, and refuses it once the lease is released", async () => {
    const gateway = await startGateway();
    const { secret: token } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    await startWorker({ label: "worker-a", model: "Pixel-A", token, stdout: "" });
    await vi.waitFor(async () => {
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(workerServes(workers, "Pixel-A")).toBe(true);
    });
    const grant = await gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", platform: "android", noWait: true },
      agentSession(),
    );
    const { secret } = await gateway.dispatch(
      "lease.handover",
      { leaseId: grant.lease.id },
      agentSession(),
    );
    const read = async () =>
      fetch(`http://127.0.0.1:${String(gatewayPort)}/v1/leases/${grant.lease.id}`, {
        headers: { authorization: `Bearer ${secret}` },
      });

    // why: an open session keeps its scope past the lease's end, so each call of it is held to the live lease.
    const held = agentSession({
      scope: { grantedAt: grant.lease.grantedAt, handoverId: "hov_open", leaseId: grant.lease.id },
      via: "handover",
    });
    const get = () => gateway.dispatch("lease.get", { leaseId: grant.lease.id }, held);
    expect((await read()).status).toBe(200);
    await expect(get()).resolves.toMatchObject({ lease: { id: grant.lease.id } });

    await gateway.dispatch("lease.release", { leaseId: grant.lease.id }, agentSession());
    await vi.waitFor(async () => expect((await read()).status).toBe(401));
    await expect(get()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  }, 30_000);

  it("reports a worker running and grants a no-wait lease on it, when the worker's socket claim is slow", async () => {
    const gateway = await startGateway();
    const { secret } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    const transport = new NodeIpcTransport();
    let claimSocket = (): void => undefined;
    const socketClaimHeld = new Promise<void>((resolve) => {
      claimSocket = resolve;
    });
    const slowClaim: IpcConnector & IpcListenerFactory = {
      connect: (endpoint) => transport.connect(endpoint),
      listen: async (endpoint, accept) => {
        await socketClaimHeld;
        return transport.listen(endpoint, accept);
      },
    };

    const started = startWorker({
      ipc: slowClaim,
      label: "worker-a",
      model: "Pixel-A",
      stdout: "hello-from-a",
      token: secret,
    });
    // why: The claim is held long enough for an uplink that dials at once to join and be read.
    await vi
      .waitFor(
        async () => {
          const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
          expect(workerServes(workers, "Pixel-A")).toBe(true);
        },
        { timeout: 2_000 },
      )
      .catch(() => undefined);
    claimSocket();
    await started;
    await vi.waitFor(async () => {
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(workerServes(workers, "Pixel-A")).toBe(true);
    });

    const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
    expect(workers.map((worker) => worker.health)).toEqual(["running"]);
    const grant = await gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", platform: "android", noWait: true },
      agentSession(),
    );
    expect(grant.lease.worker?.label).toBe("worker-a");
    await gateway.dispatch("lease.release", { leaseId: grant.lease.id }, agentSession());
  }, 30_000);

  /**
   * why: #119's own flagship: drain semantics, `WORKER_UNREACHABLE`-shaped exclusion, and reconnect
   * rebuild, proved together over real processes and a real WebSocket restart -- not the
   * scripted uplink `fleet-coordinator.test.ts` and `dispatcher-leases.test.ts` already cover each
   * piece of in isolation (including §27a's ownership round trip, pinned there too). What only
   * this shape of test can catch: the gateway's own persisted state (`instance.json`,
   * the drained workers and join tokens in `state.db`) actually surviving a real `stop()`/`startDaemon()` cycle, and
   * a real worker's own `GatewayUplink` actually redialling and reconnecting on its own backoff
   * once the new process is listening again.
   */
  it("drains one worker, kills it, restarts the gateway, and proves the surviving worker's lease outlives the restart with renewing resumed (ADR §9/§27a/§30, #119)", async () => {
    const { daemon: firstGateway, filesystem, directory } = await startRestartableGateway();
    const { secret: tokenA } = await firstGateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    const { secret: tokenB } = await firstGateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-b" },
      adminSession(),
    );

    await startWorker({
      label: "worker-a",
      model: "Pixel-A",
      token: tokenA,
      stdout: "hello-from-a",
      gatewayUrl: restartGatewayUrl(),
    });
    const workerB = await startWorker({
      label: "worker-b",
      model: "Pixel-B",
      token: tokenB,
      stdout: "hello-from-b",
      gatewayUrl: restartGatewayUrl(),
    });

    // why: C3 (round 1 review, #119): gate on both views actually being usable, not merely
    // `connected` -- see `workerServes`'s own doc comment. This also doubles as the second-order
    // fix the review calls for: it is a positive assertion, *before* draining, that worker-b's
    // view already carries "Pixel-B" -- so the later `NO_CAPACITY` below can only mean the drain
    // excluded it, never that its catalog just had not landed yet.
    await vi.waitFor(async () => {
      const { workers } = await firstGateway.dispatch("worker.list", {}, adminSession());
      expect(workerServes(workers, "Pixel-A")).toBe(true);
      expect(workerServes(workers, "Pixel-B")).toBe(true);
    });
    const beforeDrain = (await firstGateway.dispatch("worker.list", {}, adminSession())).workers;
    const workerBId = beforeDrain.find((worker) => worker.label === "worker-b")?.id;
    if (workerBId === undefined) throw new Error("worker-b never connected");

    // why: a `requesterId` distinct from the session principal, because with both defaulted to
    // `session.principal` the renew below would still pass if the rebuilt index re-derived
    // `ownerId` from `requesterId`.
    const grant = await firstGateway.dispatch(
      "lease.request",
      {
        model: "Pixel-A",
        platform: "android",
        noWait: true,
        requesterId: "fleet-owner-session-1",
      },
      agentSession({ principal: "fleet-owner" }),
    );
    expect(grant.lease.worker?.label).toBe("worker-a");

    await firstGateway.dispatch("worker.drain", { workerId: workerBId }, adminSession());
    await vi.waitFor(async () => {
      const { workers } = await firstGateway.dispatch("worker.list", {}, adminSession());
      expect(workers.find((worker) => worker.id === workerBId)?.drained).toBe(true);
    });
    await expect(
      firstGateway.dispatch(
        "lease.request",
        { model: "Pixel-B", platform: "android", noWait: true },
        agentSession({ principal: "someone-else" }),
      ),
    ).rejects.toMatchObject({ code: "NO_CAPACITY" });

    await workerB.daemon.stop("test");
    daemons.splice(daemons.indexOf(workerB.daemon), 1);

    // why: Restart the gateway. Everything it held only in memory -- worker views, the lease index,
    // the fleet queue -- is gone (ADR §30); only what it persisted survives, because this reuses
    // the *same* directory and the *same* `Filesystem` instance rather than fabricating a fresh
    // gateway that merely happens to listen on the same port.
    await firstGateway.stop("test");
    daemons.splice(daemons.indexOf(firstGateway), 1);
    const restartedGateway = await startDaemon({
      ...hostFakes(),
      configOverrides: {
        http: { enabled: true, host: "127.0.0.1", port: restartGatewayPort },
      },
      role: "gateway",
      dataDirectory: directory,
      filesystem,
      logger: new NoopLogger(),
      version: "1.0.0-e2e",
    });
    daemons.push(restartedGateway);

    await vi.waitFor(
      async () => {
        const { workers } = await restartedGateway.dispatch("worker.list", {}, adminSession());
        expect(
          workers.some(
            (worker) => worker.label === "worker-a" && worker.connection === "connected",
          ),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );

    // why: C1 (round 1 review, #119): this is the assertion this test's own header comment promises
    // and never made -- that the drain actually survived the restart. A drained-but-absent
    // worker has no `WorkerView` at all (a view is only ever built by `connected()`/`refresh()`,
    // never synthesized from the persisted drain set on its own), so the only way to observe the
    // restarted gateway's own on-disk state through the same `worker.list` the rest of this test
    // uses is a worker bearing `workerBId` actually reconnecting to it -- "worker-b's machine
    // comes back up after maintenance" reusing the *same* directory and `Filesystem` worker-b
    // had before (so its `instance.json`, and therefore its `workerId`, survives too), exactly as
    // `restartedGateway` reuses the gateway's own. Its view is built from nothing but this fresh
    // process's own `connected()` call plus whatever `restartedGateway` loaded from
    // `state.db` at startup -- there is no other way `drained` could come back `true` here.
    const restartedWorkerB = await startWorker({
      label: "worker-b",
      model: "Pixel-B",
      token: tokenB,
      stdout: "hello-from-b",
      gatewayUrl: restartGatewayUrl(),
      existing: { directory: workerB.directory, filesystem: workerB.filesystem },
      // why: #1628: the catalog lands after `connected` and `drained`; held here so the wait below must cover it on every run.
      catalogLatencyMs: 1_000,
    });
    await vi.waitFor(
      async () => {
        const { workers } = await restartedGateway.dispatch("worker.list", {}, adminSession());
        const view = workers.find((worker) => worker.id === workerBId);
        expect(view?.connection).toBe("connected");
        expect(view?.drained).toBe(true);
        // why: `connected` and `drained` show before the catalog read lands; a fresh gateway has no older catalog, so routing answers UNKNOWN_MODEL until then.
        expect(view?.catalog?.some((entry) => entry.models.includes("Pixel-B"))).toBe(true);
      },
      { timeout: 15_000 },
    );
    // why: `drained: true` is the flag; this proves the restarted gateway also keeps routing off the worker.
    await expect(
      restartedGateway.dispatch(
        "lease.request",
        { model: "Pixel-B", platform: "android", noWait: true },
        agentSession({ principal: "someone-else" }),
      ),
    ).rejects.toMatchObject({ code: "NO_CAPACITY" });
    await restartedWorkerB.daemon.stop("test");
    daemons.splice(daemons.indexOf(restartedWorkerB.daemon), 1);

    // why: The lease survives the restart (ADR §30) and renewing resumes for its original requester
    // once the reconnect rebuild has run -- retried because the rebuild races the reconnect
    // itself becoming visible above.
    const renewed = await vi.waitFor(
      () =>
        restartedGateway.dispatch(
          "lease.renew",
          { leaseId: grant.lease.id },
          agentSession({ principal: "fleet-owner" }),
        ),
      { timeout: 15_000 },
    );
    expect(renewed.ttlDeadline).toBeGreaterThan(grant.lease.ttlDeadline);

    // why: ...and refused for anyone else (ADR §27a, pinned end to end across a real restart): the
    // owner this gateway forwarded before it died is what the rebuilt lease authorizes against,
    // not whichever principal happens to ask first.
    await expect(
      restartedGateway.dispatch(
        "lease.renew",
        { leaseId: grant.lease.id },
        agentSession({ principal: "an-impostor" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await restartedGateway.dispatch(
      "lease.release",
      { leaseId: grant.lease.id },
      agentSession({ principal: "fleet-owner" }),
    );
  }, 55_000);

  it("a worker its gateway drained starts no background seed settle, before or after the worker's restart, still runs simlock seed, and settles again once undrained", async () => {
    const gateway = await startGateway();
    const { secret: token } = await gateway.dispatch(
      "token.create",
      { role: "worker", label: "worker-a" },
      adminSession(),
    );
    const quick = (id: string) => ({
      id,
      kind: "seed" as const,
      leases: 4,
      model: "Pixel-Q",
      osVersion: "18.0",
      settled: false,
    });
    const boot = async (existing?: { filesystem: Filesystem; directory: string }) => {
      const clock = new FakeClock();
      const worker = await startWorker({
        clock,
        label: "worker-a",
        model: "Pixel-A",
        stdout: "",
        token,
        ...(existing === undefined ? {} : { existing }),
        onDriver: (driver) => {
          driver.setSources([quick("quick-seed")]);
          Object.assign(driver, {
            ensureSeed: async () => ({ leases: 0, settled: false, sourceId: "made-seed" }),
            settleSeed: async (sourceId: string) => {
              if (sourceId === "quick-seed") driver.setSources([]);
              return { reason: "idle", settledAfterMs: 1_000, sourceId: `${sourceId}-settled` };
            },
          });
        },
      });
      const id = await vi.waitFor(async () => {
        const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
        expect(workerServes(workers, "Pixel-A")).toBe(true);
        // why: a connect clears `catalogReadAt`, and only a read sent after the gateway's drain call sets it again, so the worker has been told by then.
        expect(workers[0]?.catalogReadAt).toBeDefined();
        return workers[0]?.id ?? "";
      });
      const settles = async () => {
        const events = (await worker.daemon.dispatch("events.replay", {}, adminSession())) as {
          readonly event: string;
          readonly payload: { readonly sourceId?: string; readonly trigger?: string };
        }[];
        return events
          .filter(({ event }) => event === "seed.settle-started")
          .map(({ payload }) => `${String(payload.trigger)} ${String(payload.sourceId)}`);
      };
      // why: checks run one at a time, so a settle the advance set off has started before the operator's, whose answer ends the wait.
      const passCheckThenSeed = async () => {
        clock.advance(5 * 60_000);
        await worker.daemon.dispatch(
          "seed.make",
          { model: "Pixel-A", osVersion: "18.0", platform: "android" },
          adminSession(),
        );
      };
      return { ...worker, clock, id, passCheckThenSeed, settles };
    };

    const first = await boot();
    await gateway.dispatch("worker.drain", { workerId: first.id }, adminSession());
    await first.passCheckThenSeed();
    const whileDrained = await first.settles();
    await first.daemon.stop("test");
    daemons.splice(daemons.indexOf(first.daemon), 1);
    await vi.waitFor(async () => {
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(workers).toMatchObject([{ connection: "disconnected", drained: true }]);
    });

    const restarted = await boot(first);
    await restarted.passCheckThenSeed();
    expect({ afterRestart: await restarted.settles(), whileDrained }).toEqual({
      afterRestart: ["operator made-seed"],
      whileDrained: ["operator made-seed"],
    });

    await gateway.dispatch("worker.undrain", { workerId: first.id }, adminSession());
    restarted.clock.advance(5 * 60_000);
    await vi.waitFor(async () => {
      expect(await restarted.settles()).toEqual(["operator made-seed", "background quick-seed"]);
    });
  });

  const destinationFor = (overrides: Partial<AlertDestination>): AlertDestination => ({
    name: "audit",
    format: "generic",
    url: "https://alerts.example.com/hook",
    events: ["component.install-failed"],
    secret: "e2e-secret",
    ...overrides,
  });

  async function workerToken(gateway: DaemonServer, label: string): Promise<string> {
    const { secret } = await gateway.dispatch(
      "token.create",
      { role: "worker", label },
      adminSession(),
    );
    return secret;
  }

  it("a worker with a destination posts nothing, while its gateway posts the relayed event", async () => {
    const gatewayPoster = new FakeWebhookPoster();
    const workerPoster = new FakeWebhookPoster();
    const destinations = [destinationFor({})];
    const gateway = await startGateway({ destinations, poster: gatewayPoster });
    let driver: FakeDriver | undefined;
    const worker = await startWorker({
      label: "worker-a",
      model: "Pixel-A",
      token: await workerToken(gateway, "worker-a"),
      stdout: "a",
      alerts: { destinations, poster: workerPoster },
      onDriver: (created) => {
        driver = created;
      },
    });

    await vi.waitFor(async () => {
      const events = (await gateway.dispatch("events.replay", {}, adminSession())) as Array<{
        readonly event: string;
      }>;
      expect(events.some((entry) => entry.event === "worker.connected")).toBe(true);
    });
    driver?.failOn("installComponent", 1, new Error("installer exited 1"));
    await expect(
      worker.daemon.dispatch(
        "component.install",
        { platform: "android", version: "35" },
        adminSession(),
      ),
    ).rejects.toThrow();

    await vi.waitFor(() => expect(gatewayPoster.requests).toHaveLength(1));
    const body = JSON.parse(gatewayPoster.requests[0]?.body ?? "");
    expect(body.event).toBe("component.install-failed");
    expect(body.payload.workerId).toEqual(expect.any(String));
    expect(workerPoster.requests).toEqual([]);
  }, 30_000);

  it("stopping a gateway sends no worker.disconnected and aborts a try in flight", async () => {
    const poster = new FakeWebhookPoster();
    poster.respond = (request) =>
      request.url.includes("stuck") ? new Promise(() => {}) : Promise.resolve({ status: 200 });
    const gateway = await startGateway({
      destinations: [
        destinationFor({
          name: "quick",
          url: "https://quick.example.com/x",
          events: ["worker.disconnected"],
        }),
        destinationFor({
          name: "stuck",
          url: "https://stuck.example.com/x",
          events: ["worker.connected"],
        }),
      ],
      poster,
    });
    await startWorker({
      label: "worker-a",
      model: "Pixel-A",
      token: await workerToken(gateway, "worker-a"),
      stdout: "a",
    });
    await vi.waitFor(() => expect(poster.requests).toHaveLength(1));
    const stuck = poster.requests[0];
    expect(stuck?.url).toBe("https://stuck.example.com/x");

    await gateway.stop("test");

    expect(stuck?.signal.aborted).toBe(true);
    expect(poster.requests.filter((request) => request.url.includes("quick"))).toEqual([]);
  }, 30_000);

  it("a worker joining a gateway with a generic destination makes a loopback receiver get one signed worker.connected naming that worker, and with a slack destination one message naming the worker's label", async () => {
    const received: Array<{ url: string; headers: Record<string, unknown>; body: string }> = [];
    const receiver: Server = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          url: request.url ?? "",
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    try {
      const port = (receiver.address() as { port: number }).port;
      const gateway = await startGateway({
        destinations: [
          destinationFor({ url: `http://127.0.0.1:${port}/hook`, events: ["worker.connected"] }),
          {
            name: "chat",
            format: "slack",
            url: `http://127.0.0.1:${port}/slack`,
            events: ["worker.connected"],
          },
        ],
      });
      await startWorker({
        label: "worker-a",
        model: "Pixel-A",
        token: await workerToken(gateway, "worker-a"),
        stdout: "a",
      });

      await vi.waitFor(() => expect(received).toHaveLength(2));
      const message = received.find((each) => each.url === "/hook");
      const chat = received.find((each) => each.url === "/slack");
      expect(message?.headers["x-simlock-signature"]).toBe(
        `sha256=${createHmac("sha256", "e2e-secret")
          .update(message?.body ?? "")
          .digest("hex")}`,
      );
      expect(message?.headers["x-simlock-event"]).toBe("worker.connected");
      const body = JSON.parse(message?.body ?? "");
      const { workers } = await gateway.dispatch("worker.list", {}, adminSession());
      expect(body.payload.workerId).toBe(workers[0]?.id);
      expect(body.payload.label).toBe("worker-a");
      expect(JSON.parse(chat?.body ?? "")).toEqual({
        text: "🟢 Worker worker-a connected (simlock 1.0.0-e2e).",
      });
    } finally {
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  }, 30_000);

  it("alerts.test over the gateway's real unix socket reaches a loopback receiver with the signed sample", async () => {
    const received: Array<{ headers: Record<string, unknown>; body: string }> = [];
    const receiver: Server = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    try {
      const port = (receiver.address() as { port: number }).port;
      const gateway = await startGateway({
        destinations: [destinationFor({ name: "ops", url: `http://127.0.0.1:${port}/hook` })],
      });
      const { secret } = await gateway.dispatch(
        "token.create",
        { role: "operator", label: "alerts-test" },
        adminSession(),
      );
      const client = await connectSimlockAdmin({
        endpoint: resolveDaemonSocketPath(directories.at(-1) as string),
        credential: secret,
      });
      try {
        await expect(client.testAlertDestination({ destination: "ops" })).resolves.toEqual({
          destination: "ops",
          status: 200,
        });
      } finally {
        await client.close();
      }

      expect(received).toHaveLength(1);
      const body = received[0]?.body ?? "";
      expect(JSON.parse(body)).toMatchObject({
        seq: 0,
        event: "alerts.test-sent",
        payload: { destination: "ops" },
        module: "alerts",
      });
      expect(received[0]?.headers["x-simlock-event"]).toBe("alerts.test-sent");
      expect(received[0]?.headers["x-simlock-signature"]).toBe(
        `sha256=${createHmac("sha256", "e2e-secret").update(body).digest("hex")}`,
      );
    } finally {
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  }, 30_000);
});
