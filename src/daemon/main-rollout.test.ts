import { hostFakes } from "../test-support/host-fakes.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeDeviceDataTables } from "../core/testing.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock, SystemClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { FakeNpmCli, FakeUpdaterLauncher, type NpmJsonOutcome } from "../ports/service/index.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import type { DaemonServer } from "./server.js";
import { noRegistry, start, stopDaemons } from "./test-main.js";
import { runningDaemons, temporaryDirectories } from "./test-server.js";

// why: a gateway's composition of its rollout lives in `startDaemon` (`main.ts`), which only a started gateway with a real worker joined to it can show; the rollout's own rules are proved in `fleet-rollout*.test.ts`.
afterEach(stopDaemons);

const DAY_MS = 24 * 60 * 60_000;
const TICK_MS = 5 * 60_000;

const operator = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "test-operator",
  role: "admin",
} as const;

// why: 0.5.0 asks for no worker older than itself and 0.4.0 for none older than the gateway's own 0.3.0, so which of the two the daily check steps to says which workers it counted.
class ReleaseNpm extends FakeNpmCli {
  gate: Promise<void> | undefined;
  // why: the rollout's own install check is the first and the update's own is the second; a gate from the second holds the launch after the rollout's last look at a pause.
  gateFrom = 1;
  installChecks = 0;
  down = false;

  constructor() {
    super({
      globalRoot: [{ ok: true, output: "/opt" }],
      times: [
        {
          ok: true,
          value: { "0.4.0": "1970-01-01T00:00:00.000Z", "0.5.0": "1970-01-01T00:00:00.000Z" },
        },
      ],
      versions: [{ ok: true, value: ["0.3.0", "0.4.0", "0.5.0"] }],
      view: [{ ok: true, output: "0.5.0" }],
    });
  }

  override async field(spec: string, path: string): Promise<NpmJsonOutcome> {
    await super.field(spec, path).catch(() => undefined);
    return {
      ok: true,
      value: path === "simlock.oldestWorker" && spec === "simlock@0.4.0" ? "0.3.0" : null,
    };
  }

  override async view(spec: string, signal?: AbortSignal) {
    return this.down
      ? ({ ok: false, message: "registry down" } as const)
      : super.view(spec, signal);
  }

  override async globalRoot() {
    this.installChecks += 1;
    if (this.installChecks >= this.gateFrom) await this.gate;
    return super.globalRoot();
  }
}

async function startGateway(
  options: {
    auto?: boolean;
    registryDown?: boolean;
    files?: Readonly<Record<string, string>>;
    npm?: FakeNpmCli;
    otherRoleRunning?: boolean;
  } = {},
) {
  const launcher = new FakeUpdaterLauncher();
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/opt/simlock");
  const directory = await mkdtemp(join(tmpdir(), "simlock-main-rollout-"));
  temporaryDirectories.push(directory);
  await filesystem.mkdirp(directory);
  for (const [name, contents] of Object.entries(options.files ?? {})) {
    await filesystem.writeFileAtomic(join(directory, name), contents);
  }
  const clock = new FakeClock(1_000);
  const npm = options.npm ?? new ReleaseNpm();
  if (npm instanceof ReleaseNpm) npm.down = options.registryDown === true;
  const { port, started: daemon } = await startOnFreePort((port) =>
    startDaemon({
      clock,
      configOverrides: {
        http: { enabled: true, host: "127.0.0.1", port },
        // why: a disconnected view is dropped after `disconnectedRetentionMs`, and a test that advances a day to the daily check keeps it, so the check has a disconnected worker to leave uncounted.
        gateway: { disconnectedRetentionMs: 7 * DAY_MS },
        update: options.auto === false ? { auto: "off" } : { auto: "latest", minAgeMs: 0 },
      },
      dataDirectory: directory,
      drivers: [],
      filesystem,
      ...hostFakes(),
      logger: new NoopLogger(),
      npm,
      role: "gateway",
      updater: {
        launcher,
        otherRoleRunning: async () => options.otherRoleRunning === true,
        packageRoot: "/opt/simlock",
      },
      version: "0.3.0",
    } as StartDaemonOptions),
  );
  runningDaemons.push(daemon);
  return { clock, daemon, directory, filesystem, launcher, npm, port };
}

type Gateway = Awaited<ReturnType<typeof startGateway>>;

async function joinWorker(
  gateway: Gateway,
  version: string,
  extra: Partial<StartDaemonOptions> = {},
) {
  const { secret: token } = (await gateway.daemon.dispatch(
    "token.create",
    { role: "worker", label: `worker-${version}` },
    operator,
  )) as { secret: string };
  const directory = await mkdtemp(join(tmpdir(), "simlock-main-rollout-worker-"));
  temporaryDirectories.push(directory);
  const worker = await startDaemon({
    ...hostFakes(),
    configOverrides: {
      capabilities: { fseventsd: { enabled: false } },
      gateway: { label: `worker-${version}`, token, url: `ws://127.0.0.1:${gateway.port}` },
    },
    dataDirectory: directory,
    deviceDataTables: fakeDeviceDataTables,
    drivers: [
      new FakeDriver({
        availableOsVersions: ["18.0"],
        clock: new SystemClock(),
        platform: "android",
      }),
    ],
    filesystem: new MemoryFilesystem(),
    logger: new NoopLogger(),
    npm: noRegistry(),
    version,
    ...extra,
  });
  runningDaemons.push(worker);
  await expect.poll(async () => (await workersOf(gateway.daemon))[0]?.connection).toBe("connected");
  return worker;
}

async function workersOf(daemon: DaemonServer) {
  const { workers } = (await daemon.dispatch("worker.list", {}, operator)) as {
    workers: { id: string; connection: string; held: boolean; version?: string }[];
  };
  return workers;
}

const launchTargets = (gateway: Gateway) =>
  gateway.launcher.launches.flatMap((launch) => ("to" in launch ? [launch.to] : []));

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
};

const autoUpdateOf = async (daemon: DaemonServer) =>
  (
    (await daemon.dispatch("status.get", {}, operator)) as {
      daemon: { autoUpdate: Record<string, unknown> };
    }
  ).daemon.autoUpdate;

describe("a gateway's rollout composed by startDaemon", () => {
  it.each([
    { name: "connected and undrained", leave: undefined, to: "0.4.0" },
    { name: "drained", leave: "drain", to: "0.5.0" },
    { name: "disconnected", leave: "disconnect", to: "0.5.0" },
  ] as const)(
    "its daily check steps to $to when its one worker is $name",
    async ({ leave, to }) => {
      // why: the registry is down at the start, so no pick from before the worker joined can launch anything: the step comes from the daily check alone.
      const gateway = await startGateway({ registryDown: true });
      const worker = await joinWorker(gateway, "0.2.0");
      const [joined] = await workersOf(gateway.daemon);
      if (leave === "drain") {
        await gateway.daemon.dispatch("worker.drain", { workerId: joined?.id }, operator);
      }
      if (leave === "disconnect") {
        await worker.stop("test");
        await expect
          .poll(async () => (await workersOf(gateway.daemon))[0]?.connection)
          .toBe("disconnected");
      }

      (gateway.npm as ReleaseNpm).down = false;
      gateway.clock.advance(DAY_MS);

      await expect
        .poll(() => (gateway.clock.advance(TICK_MS), launchTargets(gateway)))
        .toEqual([to]);
    },
  );

  it("hands the daily check the workers it counts on a gateway, and on a worker none", async () => {
    const gateway = await startGateway();
    const workerNpm = new ReleaseNpm();
    await start({
      configOverrides: {
        capabilities: { "agent-device": { enabled: false }, fseventsd: { enabled: false } },
        http: { enabled: false },
        update: { auto: "latest", minAgeMs: 0 },
      },
      npm: workerNpm,
      version: "0.3.0",
    });

    const asked = (npm: FakeNpmCli) =>
      npm.calls.filter((call) => call.path === "simlock.oldestWorker");
    await expect.poll(() => asked(gateway.npm)).not.toEqual([]);
    expect(asked(workerNpm)).toEqual([]);
    expect(workerNpm.calls.some((call) => call.path === "deprecated")).toBe(true);
  });

  it.each([
    { name: "names the package root itself", root: "/opt/simlock" },
    { name: "names a link to the package root", root: "/linked-simlock" },
  ])(
    "updates a gateway and the worker on its install together when the worker $name: that worker is never counted, and the one launch names it",
    async ({ root }) => {
      // why: the registry is down at the start, so the launch comes from the daily check alone, which steps to 0.5.0 only when the 0.2.0 worker is left out of the count (0.4.0 otherwise); the gateway's shared-install check would refuse the update were the worker not on its install.
      const gateway = await startGateway({ otherRoleRunning: true, registryDown: true });
      const workerFilesystem = new MemoryFilesystem();
      await workerFilesystem.mkdirp("/opt/simlock");
      workerFilesystem.defineSymlink("/linked-simlock", "/opt/simlock");
      await joinWorker(gateway, "0.2.0", {
        filesystem: workerFilesystem,
        updater: {
          launcher: new FakeUpdaterLauncher(),
          otherRoleRunning: async () => true,
          packageRoot: root,
        },
      });

      (gateway.npm as ReleaseNpm).down = false;
      gateway.clock.advance(DAY_MS);

      await expect
        .poll(() => (gateway.clock.advance(TICK_MS), gateway.launcher.launches))
        .toMatchObject([{ to: "0.5.0", withWorker: true }]);
    },
  );

  it("carries the rollout's last skip and the last automatic update in autoUpdate", async () => {
    const gateway = await startGateway({
      files: {
        "auto-update.json": JSON.stringify({ lastUpdate: { from: "0.2.0", to: "0.3.0", at: 500 } }),
      },
    });
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ lastSkip: null });

    await joinWorker(gateway, "0.2.0");

    await expect
      .poll(async () => (await autoUpdateOf(gateway.daemon)).lastSkip)
      .toMatchObject({ reason: "workers-behind", to: "0.5.0" });
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({
      lastUpdate: { at: 500, from: "0.2.0", to: "0.3.0" },
    });
  });

  it("starts no rollout with update.auto off: a worker behind is asked to update by nobody", async () => {
    const gateway = await startGateway({ auto: false });
    const workerLauncher = new FakeUpdaterLauncher();
    const workerFilesystem = new MemoryFilesystem();
    await workerFilesystem.mkdirp("/opt/simlock");
    await joinWorker(gateway, "0.2.0", {
      filesystem: workerFilesystem,
      npm: new FakeNpmCli({
        globalRoot: [{ ok: true, output: "/opt" }],
        view: [{ ok: true, output: "0.3.0" }],
      }),
      updater: {
        launcher: workerLauncher,
        otherRoleRunning: async () => false,
        packageRoot: "/opt/simlock",
      },
    });

    for (let ticks = 0; ticks < 3; ticks += 1) {
      gateway.clock.advance(TICK_MS);
      await flush();
    }

    expect(workerLauncher.launches).toEqual([]);
    expect(launchTargets(gateway)).toEqual([]);
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ policy: "off" });
  });

  it("launches no automatic update for an attempt still resolving its install when the stop begins", async () => {
    const gateway = await startGateway();
    const npm = gateway.npm as ReleaseNpm;
    let release: () => void = () => undefined;
    npm.gate = new Promise<void>((resolve) => (release = resolve));
    gateway.clock.advance(TICK_MS);
    await expect.poll(() => npm.installChecks).toBeGreaterThan(0);

    const stopped = gateway.daemon.stop("test");
    release();
    await stopped;
    await flush();

    expect(launchTargets(gateway)).toEqual([]);
  });

  it("launches no automatic update for an attempt still resolving its install when a pause lands", async () => {
    const gateway = await startGateway();
    const npm = gateway.npm as ReleaseNpm;
    npm.gateFrom = 2;
    let release: () => void = () => undefined;
    npm.gate = new Promise<void>((resolve) => (release = resolve));
    gateway.clock.advance(TICK_MS);
    await expect.poll(() => npm.installChecks).toBe(2);

    await gateway.daemon.dispatch("update.pause", {}, operator);
    release();
    await flush();

    expect(launchTargets(gateway)).toEqual([]);
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ paused: true });
  });

  it("stops the rollout's ticks when the stop begins, so no timer is left pending once it has stopped", async () => {
    const gateway = await startGateway({ registryDown: true });
    await flush();
    expect(gateway.clock.pendingTimerCount).toBeGreaterThan(0);

    await gateway.daemon.stop("test");
    await flush();

    expect(gateway.clock.pendingTimerCount).toBe(0);
  });
});
