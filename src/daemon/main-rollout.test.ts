import { hostFakes } from "../test-support/host-fakes.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
// why: a rollout step awaits real I/O; a loaded Windows runner needs more than expect.poll's 1 s.
const POLL = { timeout: 10_000 };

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
  databases: unknown;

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
    if (this.down) return { ok: false, message: "registry down" } as const;
    const release = await super.view(spec, signal);
    return release.ok ? { ...release, databases: this.databases } : release;
  }

  override async globalRoot() {
    this.installChecks += 1;
    if (this.installChecks >= this.gateFrom) await this.gate;
    return super.globalRoot();
  }
}

// why: the stop test reads which timers of one length are still armed, so the clock keeps each pending timer's delay.
class TimersByDelay extends FakeClock {
  readonly #delays = new Map<unknown, number>();

  override setTimer(delayMs: number, callback: () => void) {
    const handle = super.setTimer(delayMs, callback);
    this.#delays.set(handle, delayMs);
    return handle;
  }

  override cancel(handle: Parameters<FakeClock["cancel"]>[0]): void {
    this.#delays.delete(handle);
    super.cancel(handle);
  }

  armed(delayMs: number): number {
    return [...this.#delays.values()].filter((delay) => delay === delayMs).length;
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
  const clock = new TimersByDelay(1_000);
  const npm = options.npm ?? new ReleaseNpm();
  if (npm instanceof ReleaseNpm) npm.down = options.registryDown === true;
  const fakes = hostFakes();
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
      ...fakes,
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
  const { releaseCheck } = fakes;
  return { clock, daemon, directory, filesystem, launcher, npm, port, releaseCheck };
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
  // why: the uplink is open before the gateway's first status read of the worker lands, and a view without that read has no install to tell the worker from the gateway's own; the test goes on from the read, which the view shows as its health, so the clock it advances next never meets a worker the gateway has not yet read.
  await expect
    .poll(async () => {
      const [view] = await workersOf(gateway.daemon);
      return view?.connection === "connected" && view.health !== undefined;
    }, POLL)
    .toBe(true);
  return worker;
}

async function workersOf(daemon: DaemonServer) {
  const { workers } = (await daemon.dispatch("worker.list", {}, operator)) as {
    workers: { id: string; connection: string; health?: string; held: boolean; version?: string }[];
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
      // why: a worker on the gateway's own release is behind nobody, so the rollout sends it nothing; a worker behind is sent an update whose answer crosses a real socket while the polls advance the fake clock, and a slow socket lets the 90 s bound end that call as sent, leaving a worker that never returns and a halt after 30 minutes, with no step ever launched.
      const worker = await joinWorker(gateway, "0.3.0");
      const [joined] = await workersOf(gateway.daemon);
      if (leave === "drain") {
        await gateway.daemon.dispatch("worker.drain", { workerId: joined?.id }, operator);
      }
      if (leave === "disconnect") {
        await worker.stop("test");
        await expect
          .poll(async () => (await workersOf(gateway.daemon))[0]?.connection, POLL)
          .toBe("disconnected");
      }

      (gateway.npm as ReleaseNpm).down = false;
      gateway.clock.advance(DAY_MS);

      await expect
        .poll(() => (gateway.clock.advance(TICK_MS), launchTargets(gateway)), POLL)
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
    await expect.poll(() => asked(gateway.npm), POLL).not.toEqual([]);
    expect(asked(workerNpm)).toEqual([]);
    expect(workerNpm.calls.some((call) => call.path === "deprecated")).toBe(true);
  });

  it.each([
    { name: "names the package root itself", root: "/opt/simlock" },
    { name: "names a link to the package root", root: "/linked-simlock" },
  ])(
    "updates a gateway and the worker on its install together when the worker $name: that worker is never counted, the release is checked once, and the one launch names the worker and the hash",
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
        .poll(() => gateway.npm.calls.some((call) => call.path === "simlock.oldestWorker"), POLL)
        .toBe(true);
      await flush();
      // why: one advance to the next tick, then the clock stands still: the worker answers over a real socket, and a clock that went on with every poll would end the bounds of the gateway's calls first and close the uplink.
      gateway.clock.advance(TICK_MS);
      await expect
        .poll(() => gateway.launcher.launches, POLL)
        .toMatchObject([{ to: "0.5.0", withWorker: true, sha512: expect.any(String) }]);
      expect(gateway.releaseCheck.checked).toEqual(["0.5.0"]);
    },
  );

  it("skips its own update, with no halt, when the release cannot read a database of the worker it would restart with it, whose folder is the one in its own home", async () => {
    const home = await mkdtemp(join(tmpdir(), "simlock-main-rollout-home-"));
    temporaryDirectories.push(home);
    vi.stubEnv("SIMLOCK_HOME", home);
    onTestFinished(() => void vi.unstubAllEnvs());
    const npm = new ReleaseNpm();
    // why: a gateway's own state.db has no registry, so only the worker's file can refuse this.
    npm.databases = { "state.db": { registry: 13 } };
    const gateway = await startGateway({ npm, otherRoleRunning: true });
    const workerFilesystem = new MemoryFilesystem();
    await workerFilesystem.mkdirp("/opt/simlock");
    await joinWorker(gateway, "0.2.0", {
      dataDirectory: home,
      filesystem: workerFilesystem,
      updater: {
        launcher: new FakeUpdaterLauncher(),
        otherRoleRunning: async () => true,
        packageRoot: "/opt/simlock",
      },
    });

    // why: as for the shared install below, one advance and then a clock that stands still.
    gateway.clock.advance(DAY_MS);
    await expect
      .poll(async () => (await autoUpdateOf(gateway.daemon)).lastSkip, POLL)
      .toMatchObject({
        reason: "database-newer",
        message: expect.stringMatching(
          /^simlock 0\.\d\.0 cannot read the state\.db of the worker that shares this install \(registry is at version 14, it reads up to 13\)\. Nothing changed\.$/,
        ),
      });
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ halted: null });
    expect(gateway.launcher.launches).toEqual([]);
    expect((await workersOf(gateway.daemon))[0]?.held).toBe(false);
  });

  it("launches no update for a worker on its install while no worker runs in the gateway's own home (B27), and does not blame the database an earlier worker left there", async () => {
    const home = await mkdtemp(join(tmpdir(), "simlock-main-rollout-home-"));
    temporaryDirectories.push(home);
    vi.stubEnv("SIMLOCK_HOME", home);
    onTestFinished(() => void vi.unstubAllEnvs());
    const npm = new ReleaseNpm();
    npm.databases = { "state.db": { registry: 13 } };
    const gateway = await startGateway({ npm, otherRoleRunning: false });
    const workerFilesystem = new MemoryFilesystem();
    await workerFilesystem.mkdirp("/opt/simlock");
    await joinWorker(gateway, "0.2.0", {
      dataDirectory: home,
      filesystem: workerFilesystem,
      updater: {
        launcher: new FakeUpdaterLauncher(),
        otherRoleRunning: async () => true,
        packageRoot: "/opt/simlock",
      },
    });

    // why: one advance to the first tick, then the clock stands still: a clock advanced on every poll runs the worker's uplink out, and a worker no longer joined is a case of its own.
    gateway.clock.advance(DAY_MS);
    await expect
      .poll(async () => (await autoUpdateOf(gateway.daemon)).lastSkip, POLL)
      .toMatchObject({ reason: "shared-install" });
    expect(gateway.launcher.launches).toEqual([]);
  });

  it("carries the rollout's last skip and the last automatic update in autoUpdate, taking no step in the 5 minutes after its start", async () => {
    const gateway = await startGateway({
      files: {
        "auto-update.json": JSON.stringify({ lastUpdate: { from: "0.2.0", to: "0.3.0", at: 500 } }),
      },
    });
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ lastSkip: null });

    await joinWorker(gateway, "0.2.0");
    gateway.clock.advance(TICK_MS);
    await flush();
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ lastSkip: null });

    // why: the tick bounds its call to the worker by 90 s on the fake clock, and the worker's refusal crosses a real socket; a clock advanced on every poll fires that bound first where the socket is slow (Windows), the update counts as sent, the worker is never skipped and no skip shows. One advance to the first tick past the soak, then a wait with the clock still, leaves the refusal the only way the call ends.
    gateway.clock.advance(TICK_MS);
    await expect
      .poll(async () => (await autoUpdateOf(gateway.daemon)).lastSkip, POLL)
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
    await expect
      .poll(() => (gateway.clock.advance(TICK_MS), npm.installChecks), POLL)
      .toBeGreaterThan(0);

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
    // why: the rollout does nothing for the gateway in the 10 minutes after its start, so the first tick past them is the second advance.
    gateway.clock.advance(TICK_MS);
    await flush();
    gateway.clock.advance(TICK_MS);
    await expect.poll(() => npm.installChecks).toBe(2);

    await gateway.daemon.dispatch("update.pause", {}, operator);
    release();
    await flush();

    expect(launchTargets(gateway)).toEqual([]);
    expect(await autoUpdateOf(gateway.daemon)).toMatchObject({ paused: true });
  });

  it.each([
    { name: "a pause", file: { paused: true }, step: "paused", halted: false, paused: true },
    {
      name: "a halt",
      file: {
        halted: { to: "0.5.0", workerId: null, reason: "gateway-failed", message: "failed", at: 1 },
      },
      step: "halted",
      halted: true,
      paused: false,
    },
  ])(
    "shows $name that auto-update.json holds from the first status call after a start, before any tick",
    async ({ file, step, halted, paused }) => {
      const gateway = await startGateway({
        files: { "auto-update.json": JSON.stringify(file) },
      });

      const status = (await gateway.daemon.dispatch("update.status", {}, operator)) as {
        autoUpdate: { halted: unknown; paused: boolean };
        rollout: { halted: unknown; step: string } | null;
      };

      expect(status.autoUpdate.paused).toBe(paused);
      expect(status.autoUpdate.halted !== null).toBe(halted);
      expect(status.rollout?.step).toBe(step);
      expect(status.rollout?.halted !== null).toBe(halted);
    },
  );

  it("stops the rollout's ticks when the stop begins, so no timer is left pending once it has stopped", async () => {
    const gateway = await startGateway({ registryDown: true });
    await flush();
    expect(gateway.clock.pendingTimerCount).toBeGreaterThan(0);

    await gateway.daemon.stop("test");
    await flush();

    expect(gateway.clock.pendingTimerCount).toBe(0);
  });

  // why: the stop's own teardown disposes the ticks too, later; only the disposal the stop's first step makes keeps a tick from firing while the stop still waits on the listener, so it is read in the same turn the stop is asked for.
  it("cancels the rollout's tick timer in the turn the stop is asked for, not only once the stop has finished", async () => {
    const gateway = await startGateway({ registryDown: true });
    await flush();
    expect(gateway.clock.armed(TICK_MS)).toBeGreaterThan(0);

    const stopped = gateway.daemon.stop("test");

    expect(gateway.clock.armed(TICK_MS)).toBe(0);
    await stopped;
  });
});
