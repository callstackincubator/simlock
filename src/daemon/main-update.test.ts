import { hostFakes } from "../test-support/host-fakes.js";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeDriver } from "../driver-api/testing.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import { DAEMON_PROTOCOL_VERSION } from "../daemon-protocol/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import {
  FakeNpmCli,
  FakeReleaseCheck,
  FakeUpdaterLauncher,
  type NpmCli,
  type NpmOutcome,
  NodeNpmCli,
  resolveDaemonSocketPath,
} from "../ports/service/index.js";
import { IpcError, MemoryIpcTransport } from "../ports/link/index.js";
import { JsonLinesLogger, MemoryLogSink, NoopLogger } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "../ports/process/index.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import type { DaemonServer } from "./server.js";
import { STANDALONE_OFF, start, stopDaemons } from "./test-main.js";
import { flush, runningDaemons, temporaryDirectories } from "./test-server.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { promiseState } from "../test-support/promise-state.js";
import { startOnFreePort } from "../test-support/loopback-port.js";

afterEach(stopDaemons);

describe("startDaemon version check", () => {
  const operator = {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "test-operator",
    role: "admin",
  } as const;

  async function startChecked(npm: NpmCli, overrides: Partial<StartDaemonOptions> = {}) {
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-version-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const sink = new MemoryLogSink();
    const { started: daemon } = await startOnFreePort((port) =>
      startDaemon({
        clock,
        dataDirectory: directory,
        drivers: [],
        filesystem: new MemoryFilesystem(),
        ...hostFakes(),
        logger: new JsonLinesLogger({ clock, level: "debug", sink }),
        npm,
        version: "0.3.0",
        ...overrides,
        // why: a gateway without an http override binds the default port 4700, which a real gateway on the host may hold.
        configOverrides: {
          ...(overrides.role === "gateway"
            ? { http: { enabled: true, host: "127.0.0.1", port } }
            : STANDALONE_OFF),
          ...overrides.configOverrides,
        },
      } as StartDaemonOptions),
    );
    runningDaemons.push(daemon);
    return { clock, daemon, sink };
  }

  const latestOf = async (daemon: DaemonServer) =>
    ((await daemon.dispatch("status.get", {}, operator)) as { daemon: { latestVersion: unknown } })
      .daemon.latestVersion;

  it("a worker and a gateway ask who built a release, or with update.verify false ask nobody and warn an operator in doctor", async () => {
    for (const role of ["worker", "gateway"] as const) {
      for (const verify of [true, false]) {
        const filesystem = new MemoryFilesystem();
        await filesystem.mkdirp("/opt/simlock");
        const launcher = new FakeUpdaterLauncher();
        const releaseCheck = new FakeReleaseCheck();
        const npm = new FakeNpmCli({
          view: [{ ok: true, output: "0.4.0" }],
          globalRoot: [{ ok: true, output: "/opt" }],
        });
        const { daemon } = await startChecked(npm, {
          role,
          filesystem,
          releaseCheck,
          updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
          configOverrides: { update: { verify } },
        });
        await daemon.dispatch("daemon.update", {}, operator);

        const what = `${role}, verify ${String(verify)}`;
        expect(releaseCheck.checked, what).toEqual(verify ? ["0.4.0"] : []);
        expect(launcher.launches, what).toHaveLength(1);
        expect("sha512" in (launcher.launches[0] ?? {}), what).toBe(verify);
        const { findings } = (await daemon.dispatch("doctor.run", {}, operator)) as {
          findings: readonly { readonly kind: string }[];
        };
        const warned = findings.some(({ kind }) => kind === "update-unverified");
        expect(warned, what).toBe(!verify);
      }
    }
  });

  it("a start of either role that fails at the socket claim or the admin.token write leaves no timer and asks npm no more", async () => {
    class SecretRefusingFilesystem extends MemoryFilesystem {
      override async writeFileAtomic(
        ...arguments_: Parameters<MemoryFilesystem["writeFileAtomic"]>
      ): Promise<void> {
        if (arguments_[0].endsWith("admin.token")) throw new Error("disk is read-only");
        return super.writeFileAtomic(...arguments_);
      }
    }
    class ListenRefusingTransport extends MemoryIpcTransport {
      override async listen(endpoint: string): Promise<never> {
        throw new IpcError("unknown", `listen EACCES: permission denied ${endpoint}`, undefined);
      }
    }
    const failedStart = async (role: "worker" | "gateway", refused: "listen" | "admin.token") => {
      const npm = new FakeNpmCli({ view: [{ ok: true, output: "0.4.0\n" }] });
      const directory = await mkdtemp(join(tmpdir(), "simlock-main-version-fail-"));
      temporaryDirectories.push(directory);
      const clock = new FakeClock(1_000);
      await expect(
        startDaemon({
          clock,
          configOverrides: role === "gateway" ? {} : STANDALONE_OFF,
          dataDirectory: directory,
          drivers: [],
          filesystem:
            refused === "admin.token" ? new SecretRefusingFilesystem() : new MemoryFilesystem(),
          ...hostFakes(),
          ipc: refused === "listen" ? new ListenRefusingTransport() : new MemoryIpcTransport(),
          logger: new NoopLogger(),
          npm,
          role,
          socketPath: resolveDaemonSocketPath(directory),
          version: "0.3.0",
        } as StartDaemonOptions),
      ).rejects.toThrow(refused === "listen" ? "listen EACCES" : "disk is read-only");
      // why: the answer is processed after the call; wait it out so a leaked next-check timer exists before it is counted.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      const pending = clock.pendingTimerCount;
      clock.advance(2 * 24 * 60 * 60 * 1000);
      return { role, refused, calls: npm.calls.length, pending };
    };

    const outcomes = [];
    for (const role of ["worker", "gateway"] as const) {
      for (const refused of ["listen", "admin.token"] as const) {
        outcomes.push(await failedStart(role, refused));
      }
    }

    expect(outcomes).toEqual([
      { role: "worker", refused: "listen", calls: 1, pending: 0 },
      { role: "worker", refused: "admin.token", calls: 1, pending: 0 },
      { role: "gateway", refused: "listen", calls: 1, pending: 0 },
      { role: "gateway", refused: "admin.token", calls: 1, pending: 0 },
    ]);
  });

  it("a worker whose socket claim is refused disposes its drivers, and one that loses the claim to a live daemon leaves them to that daemon", async () => {
    class ListenFailingTransport extends MemoryIpcTransport {
      constructor(readonly code: "address-in-use" | "unknown") {
        super();
      }
      override async listen(endpoint: string): Promise<never> {
        throw new IpcError(this.code, `listen failed: ${endpoint}`, undefined);
      }
    }
    const failedStart = async (code: "address-in-use" | "unknown") => {
      const directory = await mkdtemp(join(tmpdir(), "simlock-main-claim-drivers-"));
      temporaryDirectories.push(directory);
      const clock = new FakeClock(1_000);
      const disposed: string[] = [];
      const driver = Object.assign(
        new FakeDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" }),
        {
          dispose: async () => {
            disposed.push("ios");
          },
        },
      );
      const error: unknown = await startDaemon({
        clock,
        configOverrides: STANDALONE_OFF,
        dataDirectory: directory,
        deviceDataTables: fakeDeviceDataTables,
        drivers: [driver],
        filesystem: new MemoryFilesystem(),
        ...hostFakes(),
        ipc: new ListenFailingTransport(code),
        logger: new NoopLogger(),
        npm: new FakeNpmCli({ view: [{ ok: true, output: "0.3.0\n" }] }),
        socketPath: resolveDaemonSocketPath(directory),
        version: "0.3.0",
      } as StartDaemonOptions).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      return { name: (error as Error | undefined)?.name, disposed };
    };

    expect(await failedStart("unknown")).toEqual({ name: "IpcError", disposed: ["ios"] });
    expect(await failedStart("address-in-use")).toEqual({
      name: "DaemonAlreadyRunningError",
      disposed: [],
    });
  });

  it("a start of either role whose admin.token write fails after a daemon.stop was accepted rejects with the write's error, and only once that stop has run its one teardown", async () => {
    const failedStart = async (role: "worker" | "gateway") => {
      let seen!: (secret: string) => void;
      const secretSeen = new Promise<string>((resolve) => {
        seen = resolve;
      });
      let refuse!: () => void;
      const refused = new Promise<void>((resolve) => {
        refuse = resolve;
      });
      class SecretWithheldFilesystem extends MemoryFilesystem {
        override async writeFileAtomic(
          ...arguments_: Parameters<MemoryFilesystem["writeFileAtomic"]>
        ): Promise<void> {
          if (!arguments_[0].endsWith("admin.token")) return super.writeFileAtomic(...arguments_);
          seen(arguments_[1].trim());
          await refused;
          throw new Error("disk is read-only");
        }
      }
      const directory = await mkdtemp(join(tmpdir(), "simlock-main-stop-then-fail-"));
      temporaryDirectories.push(directory);
      const clock = new FakeClock(1_000);
      const sink = new MemoryLogSink();
      const ipc = new MemoryIpcTransport();
      const socketPath = resolveDaemonSocketPath(directory);
      const disposed: string[] = [];
      const driver = Object.assign(
        new FakeDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" }),
        {
          dispose: async () => {
            disposed.push("ios");
          },
        },
      );
      const stoppedLines = () =>
        sink.records.filter((record) => record.message === "Daemon stopped").length;
      const settled = startDaemon({
        clock,
        // why: an HTTP frontend whose start the claim's hooks never began, so the stop's `stopAuxiliary` waits for the start to settle.
        configOverrides:
          role === "gateway"
            ? {}
            : { ...STANDALONE_OFF, http: { enabled: true, host: "127.0.0.1", port: 1 } },
        dataDirectory: directory,
        deviceDataTables: fakeDeviceDataTables,
        drivers: role === "gateway" ? [] : [driver],
        filesystem: new SecretWithheldFilesystem(),
        ...hostFakes(),
        ipc,
        logger: new JsonLinesLogger({ clock, level: "debug", sink }),
        npm: new FakeNpmCli({ view: [{ ok: true, output: "0.3.0\n" }] }),
        role,
        socketPath,
        version: "0.3.0",
      } as StartDaemonOptions).then(
        () => ({ outcome: "resolved" }),
        (error: unknown) => ({
          outcome: (error as Error).message,
          stoppedBefore: stoppedLines(),
          disposedBefore: [...disposed],
        }),
      );
      const secret = await secretSeen;
      const connection = await ipc.connect(socketPath);
      let received = "";
      connection.onData((chunk) => {
        received += chunk;
      });
      const send = (id: number, type: string, payload: unknown) =>
        connection.write(`${JSON.stringify({ id, payload, type })}\n`);
      await send(1, "hello", {
        clientVersion: "test",
        credential: secret,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
      });
      await expect.poll(() => received).toContain('"role":"admin"');
      await send(2, "daemon.stop", {});
      await expect.poll(() => received).toContain('"stopping":true');

      refuse();
      const result = await Promise.race([
        settled,
        new Promise<{ outcome: string }>((resolve) =>
          setTimeout(() => resolve({ outcome: "still pending after 2 s" }), 2_000),
        ),
      ]);
      return { role, ...result, stoppedAfter: stoppedLines(), disposedAfter: disposed };
    };

    expect(await failedStart("worker")).toEqual({
      role: "worker",
      outcome: "disk is read-only",
      stoppedBefore: 1,
      disposedBefore: ["ios"],
      stoppedAfter: 1,
      disposedAfter: ["ios"],
    });
    expect(await failedStart("gateway")).toEqual({
      role: "gateway",
      outcome: "disk is read-only",
      stoppedBefore: 1,
      disposedBefore: [],
      stoppedAfter: 1,
      disposedAfter: [],
    });
  });

  it("a daemon runs the version check at start without delaying ready, then after 24 h, and reports a newer latest in status.get and the daemon.update query; npm failing or answering junk keeps the last value; a stopped daemon never schedules the next check", async () => {
    const pending: ((outcome: NpmOutcome) => void)[] = [];
    const npm: NpmCli = {
      view: () => new Promise<NpmOutcome>((resolve) => pending.push(resolve)),
      download: () => Promise.reject(new Error("unused")),
      downloadedHash: () => Promise.reject(new Error("unused")),
      install: () => Promise.reject(new Error("unused")),
      globalRoot: () => Promise.reject(new Error("unused")),
      versions: () => Promise.reject(new Error("unused")),
      times: () => Promise.reject(new Error("unused")),
      field: () => Promise.reject(new Error("unused")),
    };
    const day = 24 * 60 * 60 * 1000;

    const { clock, daemon, sink } = await startChecked(npm);

    expect(pending).toHaveLength(1);
    expect(await latestOf(daemon)).toBeNull();
    pending[0]?.({ ok: true, output: "0.4.0\n" });
    await expect.poll(() => latestOf(daemon)).toBe("0.4.0");
    const query = (await daemon.dispatch("daemon.update", { query: true }, operator)) as {
      latestVersion: unknown;
    };
    expect(query.latestVersion).toBe("0.4.0");

    clock.advance(day - 1);
    expect(pending).toHaveLength(1);
    const later: NpmOutcome[] = [
      { ok: false, message: "npm did not finish within 30 seconds" },
      { ok: true, output: "not a version\n" },
      { ok: true, output: "0.5.0\n" },
    ];
    for (const [index, outcome] of later.entries()) {
      clock.advance(index === 0 ? 1 : day);
      await expect.poll(() => pending.length).toBe(index + 2);
      pending[index + 1]?.(outcome);
      const failed = index < 2;
      if (failed) {
        await expect
          .poll(() => sink.records.filter((record) => record.level === "warn").length)
          .toBe(index + 1);
      }
      await expect.poll(() => latestOf(daemon)).toBe(failed ? "0.4.0" : "0.5.0");
    }

    const off = new FakeNpmCli({ view: [{ ok: true, output: "0.9.0\n" }] });
    const disabled = await startChecked(off, { configOverrides: { update: { check: false } } });
    disabled.clock.advance(2 * day);
    expect(off.calls).toEqual([]);
    expect(await latestOf(disabled.daemon)).toBeNull();

    const stopping = await startChecked(npm);
    expect(pending).toHaveLength(5);
    await stopping.daemon.stop("test");
    pending[4]?.({ ok: true, output: "0.7.0\n" });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(stopping.clock.pendingTimerCount).toBe(0);

    // why: stopping while the next check is scheduled (no npm call in flight) must cancel that timer.
    const scheduled = new FakeNpmCli({ view: [{ ok: true, output: "0.8.0\n" }] });
    const idle = await startChecked(scheduled);
    await expect.poll(() => latestOf(idle.daemon)).toBe("0.8.0");
    await expect.poll(() => idle.clock.pendingTimerCount).toBeGreaterThan(0);
    const armed = idle.clock.pendingTimerCount;
    await idle.daemon.stop("test");
    expect(idle.clock.pendingTimerCount).toBeLessThan(armed);
    idle.clock.advance(2 * day);
    expect(scheduled.calls).toHaveLength(1);

    const gatewayNpm = new FakeNpmCli({ view: [{ ok: true, output: "0.6.0\n" }] });
    const gateway = await startChecked(gatewayNpm, {
      role: "gateway",
      configOverrides: { update: { auto: "latest" } },
    });
    await expect.poll(() => latestOf(gateway.daemon)).toBe("0.6.0");
    expect(
      gatewayNpm.calls.map((call) => call.method),
      "a gateway with update.auto on resolves its step at the daily check, as a worker resolves its pick",
    ).toEqual(["view", "view", "versions", "times"]);
  });

  // why: the npm child runs in the data directory, so one that outlives its daemon keeps that folder busy on Windows (#1852).
  it("stopping a worker or a gateway ends the npm view its version check is still waiting on", async () => {
    for (const role of ["worker", "gateway"] as const) {
      const views: { args: readonly string[]; ended: boolean }[] = [];
      const runner = {
        run: (_command: string, args: readonly string[], options: ProcessRunOptions) =>
          new Promise<ProcessResult>((resolve) => {
            const view = { args, ended: false };
            views.push(view);
            options.signal?.addEventListener("abort", () => {
              view.ended = true;
              resolve({ code: null, endedBy: "aborted", stderr: "", stdout: "" });
            });
          }),
        spawn: () => {
          throw new Error("unused");
        },
        spawnStreaming: () => {
          throw new Error("unused");
        },
      } satisfies ProcessRunner;
      const filesystem = new MemoryFilesystem();
      const script = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
      await filesystem.mkdirp(dirname(script));
      await filesystem.writeFileAtomic(script, "");
      const npm = new NodeNpmCli({ dataDirectory: tmpdir(), filesystem, runner });

      const { daemon } = await startChecked(npm, { role });
      await expect
        .poll(() => views.map((view) => view.args.slice(1)))
        .toEqual([["view", "-g", "simlock@latest", "version", "simlock.databases", "--json"]]);
      expect(views[0]?.ended).toBe(false);

      await daemon.stop("test");

      expect({ role, ended: views[0]?.ended }).toEqual({ role, ended: true });
    }
  });

  it("the test start helpers start gateways while port 4700 is taken and workers with update overrides while port 4701 is taken", async () => {
    for (const port of [4700, 4701]) {
      // why: the default port may already belong to a daemon on the host; either listener supplies the occupied-port fixture.
      const holder = createServer();
      const held = await new Promise<boolean>((resolve, reject) => {
        holder.once("error", (error: NodeJS.ErrnoException) =>
          error.code === "EADDRINUSE" ? resolve(false) : reject(error),
        );
        holder.listen(port, "127.0.0.1", () => resolve(true));
      });
      try {
        const outcomes = await Promise.allSettled(
          port === 4700
            ? [start({ role: "gateway" }), startChecked(new FakeNpmCli(), { role: "gateway" })]
            : [
                start({ configOverrides: { update: { check: false } } }),
                startChecked(new FakeNpmCli(), { configOverrides: { update: { check: false } } }),
              ],
        );

        expect(
          outcomes.map((outcome) =>
            outcome.status === "fulfilled" ? "started" : String(outcome.reason),
          ),
        ).toEqual(["started", "started"]);
      } finally {
        if (held) await new Promise<void>((resolve) => holder.close(() => resolve()));
      }
    }
  });
});

describe("startDaemon automatic update", () => {
  async function startAutomatic(filesystem = new MemoryFilesystem()) {
    await filesystem.mkdirp("/opt/simlock");
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-auto-update-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(Date.parse("2026-12-16T12:00:00.000Z"));
    const launcher = new FakeUpdaterLauncher();
    const npm = new FakeNpmCli({
      view: [{ ok: true, output: "0.4.0" }],
      globalRoot: [{ ok: true, output: "/opt" }],
      versions: [{ ok: true, value: ["0.3.0", "0.4.0"] }],
      times: [{ ok: true, value: { "0.4.0": "2026-12-01T00:00:00.000Z" } }],
      field: [{ ok: true, value: null }],
    });
    const { started: daemon } = await startOnFreePort(() =>
      startDaemon({
        clock,
        configOverrides: { ...STANDALONE_OFF, update: { auto: "latest" } },
        dataDirectory: directory,
        drivers: [],
        filesystem,
        ...hostFakes(),
        // why: no real socket, so a stop ends within turns of the event loop and one that does not wait is seen to end.
        ipc: new MemoryIpcTransport(),
        logger: new NoopLogger(),
        npm,
        socketPath: resolveDaemonSocketPath(directory),
        updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
        version: "0.3.0",
      } as StartDaemonOptions),
    );
    runningDaemons.push(daemon);
    return { clock, daemon, launcher, stored: join(directory, "auto-update.json") };
  }

  it("a worker with update.auto on launches the updater by itself, and one stopped before its tick launches none", async () => {
    const idle = await startAutomatic();
    await advanceUntil(idle.clock, () => idle.launcher.launches.length > 0, {
      withinMs: 60 * 60_000,
      stepMs: 60_000,
    });
    expect(idle.launcher.launches).toMatchObject([{ from: "0.3.0", to: "0.4.0", role: "worker" }]);

    const stopped = await startAutomatic();
    await flush();
    await stopped.daemon.stop("test");
    stopped.clock.advance(24 * 60 * 60_000);
    await flush();
    expect(stopped.launcher.launches).toEqual([]);
  });

  it("a stop during the write of pending waits for it to be taken back", async () => {
    let writing = false;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class GatedFilesystem extends MemoryFilesystem {
      override async writeFileAtomic(
        ...arguments_: Parameters<MemoryFilesystem["writeFileAtomic"]>
      ): Promise<void> {
        if (String(arguments_[1]).includes('"pending"')) {
          writing = true;
          await gate;
        }
        return super.writeFileAtomic(...arguments_);
      }
    }
    const filesystem = new GatedFilesystem();
    const worker = await startAutomatic(filesystem);
    await advanceUntil(worker.clock, () => writing, { withinMs: 60 * 60_000, stepMs: 60_000 });
    const stopped = worker.daemon.stop("test");
    // why: a stop that does not wait for the write ends within a few turns of the event loop.
    for (let turn = 0; turn < 20; turn += 1) await flush();
    const state = promiseState(stopped).state;
    release();
    await stopped;
    expect(state, "the stop waits for the write").toBe("pending");
    expect(JSON.parse(await filesystem.readFile(worker.stored))).toEqual({});
    expect(worker.launcher.launches).toEqual([]);
  });
});

describe("startDaemon gateway update", () => {
  const operator = {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "test-operator",
    role: "admin",
  } as const;

  async function startUpdatable(
    launcher: FakeUpdaterLauncher,
    filesystem = new MemoryFilesystem(),
    given?: string,
  ) {
    await filesystem.mkdirp("/opt/simlock");
    const directory = given ?? (await mkdtemp(join(tmpdir(), "simlock-main-gw-update-")));
    if (given === undefined) temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const { started: daemon } = await startOnFreePort((port) =>
      startDaemon({
        clock,
        configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
        dataDirectory: directory,
        drivers: [],
        filesystem,
        ...hostFakes(),
        logger: new NoopLogger(),
        npm: new FakeNpmCli({
          globalRoot: [{ ok: true, output: "/opt" }],
          view: [{ ok: true, output: "0.4.0" }],
        }),
        role: "gateway",
        updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
        version: "0.3.0",
      } as StartDaemonOptions),
    );
    runningDaemons.push(daemon);
    return { daemon, directory, filesystem };
  }

  const daemonOf = async (daemon: DaemonServer) =>
    ((await daemon.dispatch("status.get", {}, operator)) as { daemon: Record<string, unknown> })
      .daemon;

  it("a failed install shows in the gateway's status.get as lastUpdateFailure, and the gateway keeps serving", async () => {
    const launcher = new FakeUpdaterLauncher({
      exit: 1,
      lines: [JSON.stringify({ failed: { message: "npm exited 1", stage: "installing" } })],
    });
    const { daemon } = await startUpdatable(launcher);

    await daemon.dispatch("daemon.update", {}, operator);

    await expect
      .poll(async () => (await daemonOf(daemon)).lastUpdateFailure)
      .toEqual({
        at: 1_000,
        from: "0.3.0",
        message: "npm exited 1",
        stage: "installing",
        to: "0.4.0",
      });
    expect(await daemonOf(daemon)).toMatchObject({ health: "running", update: null });
  });

  // why: a gateway with update.auto on whose npm offers 0.4.0, started by a test that holds its launcher, directory, filesystem and clock.
  async function startAutoGateway(
    launcher: FakeUpdaterLauncher,
    filesystem: MemoryFilesystem,
    directory: string,
    clock: FakeClock,
    running: { readonly version?: string; readonly supervisor?: FakeProcessSupervisor } = {},
  ) {
    const { started: daemon } = await startOnFreePort((port) =>
      startDaemon({
        clock,
        configOverrides: {
          http: { enabled: true, host: "127.0.0.1", port },
          update: { auto: "latest", minAgeMs: 0 },
        },
        dataDirectory: directory,
        drivers: [],
        filesystem,
        ...hostFakes(),
        logger: new NoopLogger(),
        npm: new FakeNpmCli({
          field: [{ ok: true, value: null }],
          globalRoot: [{ ok: true, output: "/opt" }],
          times: [{ ok: true, value: { "0.4.0": "1970-01-01T00:00:00.000Z" } }],
          versions: [{ ok: true, value: ["0.3.0", "0.4.0"] }],
          view: [{ ok: true, output: "0.4.0" }],
        }),
        role: "gateway",
        ...(running.supervisor === undefined ? {} : { processSupervisor: running.supervisor }),
        updater: {
          launcher,
          otherRoleRunning: async () => false,
          packageRoot: "/opt/simlock",
          simlockHome: directory,
        },
        version: running.version ?? "0.3.0",
      } as StartDaemonOptions),
    );
    runningDaemons.push(daemon);
    return daemon;
  }

  it("a gateway with update.auto on updates itself at its next tick to the release its daily check picked, and its status.get carries autoUpdate", async () => {
    const launcher = new FakeUpdaterLauncher();
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/opt/simlock");
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-gw-auto-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const daemon = await startAutoGateway(launcher, filesystem, directory, clock);
    expect((await daemonOf(daemon)).autoUpdate).toMatchObject({ policy: "latest", halted: null });

    await expect
      .poll(() => {
        clock.advance(5 * 60_000);
        return launcher.launches;
      })
      .toMatchObject([{ from: "0.3.0", to: "0.4.0", role: "gateway" }]);
  });

  it("a gateway whose new release failed to start and was rolled back halts gateway-failed at its next tick and tries nothing again", async () => {
    const launcher = new FakeUpdaterLauncher();
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/opt/simlock");
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-gw-rollback-"));
    temporaryDirectories.push(directory);
    await filesystem.mkdirp(directory);
    await filesystem.writeFileAtomic(
      join(directory, "auto-update.json"),
      JSON.stringify({ pending: { from: "0.3.0", to: "0.4.0", at: 900 } }),
    );
    const clock = new FakeClock(1_000);
    const daemon = await startAutoGateway(launcher, filesystem, directory, clock);

    await expect
      .poll(async () => {
        clock.advance(5 * 60_000);
        return ((await daemonOf(daemon)).autoUpdate as { halted: unknown }).halted;
      })
      .toMatchObject({ reason: "gateway-failed", to: "0.4.0", workerId: null });
    clock.advance(5 * 60_000);
    expect(launcher.launches).toEqual([]);
  });

  it("a gateway whose new release ran but was not accepted by its updater halts gateway-failed once the old one runs again, and launches it no more", async () => {
    const launcher = new FakeUpdaterLauncher();
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/opt/simlock");
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-gw-unaccepted-"));
    temporaryDirectories.push(directory);
    await filesystem.mkdirp(directory);
    const stored = join(directory, "auto-update.json");
    const pending = { from: "0.3.0", to: "0.4.0", at: 900 };
    await filesystem.writeFileAtomic(stored, JSON.stringify({ pending }));
    await filesystem.writeFileAtomic(
      join(directory, "updater.json"),
      JSON.stringify({ pid: 555, role: "gateway", to: "0.4.0" }),
    );
    const supervisor = new FakeProcessSupervisor([555]);
    supervisor.answerCommandLine(555, "/usr/bin/node /opt/simlock/dist/updater/main.js");
    const clock = new FakeClock(1_000);
    const next = await startAutoGateway(launcher, filesystem, directory, clock, {
      version: "0.4.0",
      supervisor,
    });
    expect((await daemonOf(next)).autoUpdate).toMatchObject({ lastUpdate: null });
    await next.stop();

    await filesystem.writeFileAtomic(
      join(directory, "update-result.json"),
      JSON.stringify({
        stage: "restarting",
        from: "0.3.0",
        to: "0.4.0",
        message: "0.4.0 did not start: health failed",
        at: 1_000,
      }),
    );
    supervisor.markDead(555);
    const back = await startAutoGateway(launcher, filesystem, directory, clock, { supervisor });

    await expect
      .poll(async () => {
        clock.advance(5 * 60_000);
        return ((await daemonOf(back)).autoUpdate as { halted: unknown }).halted;
      })
      .toMatchObject({ reason: "gateway-failed", to: "0.4.0", workerId: null });
    expect(launcher.launches).toEqual([]);
  });

  it("a gateway that starts after a rolled-back update reports the failure in status.get and announces daemon.update-failed", async () => {
    const filesystem = new MemoryFilesystem();
    const failure = {
      at: 900,
      from: "0.3.0",
      message: "the new version did not start",
      stage: "restarting",
      to: "0.4.0",
    };
    const directory = await mkdtemp(join(tmpdir(), "simlock-main-gw-rolled-back-"));
    temporaryDirectories.push(directory);
    await filesystem.mkdirp(directory);
    await filesystem.writeFileAtomic(
      join(directory, "update-result.json"),
      JSON.stringify(failure),
    );
    const { daemon } = await startUpdatable(new FakeUpdaterLauncher(), filesystem, directory);

    expect((await daemonOf(daemon)).lastUpdateFailure).toEqual(failure);
    await expect(
      daemon.dispatch("events.replay", {}, operator) as Promise<readonly { event: string }[]>,
    ).resolves.toContainEqual(expect.objectContaining({ event: "daemon.update-failed" }));
    await expect(filesystem.exists(join(directory, "update-result.json"))).resolves.toBe(false);
  });
});

describe("startDaemon restart", () => {
  const operator = {
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "test-operator",
    role: "admin",
  } as const;

  async function startRestartable(
    role: "worker" | "gateway",
    launcher: FakeUpdaterLauncher,
    filesystem = new MemoryFilesystem(),
    dataDirectory?: string,
  ) {
    await filesystem.mkdirp("/opt/simlock");
    const { daemon } = await start({
      role,
      filesystem,
      ...(dataDirectory === undefined ? {} : { dataDirectory }),
      npm: new FakeNpmCli({
        globalRoot: [{ ok: true, output: "/opt" }],
        view: [{ ok: true, output: "2.0.0" }],
      }),
      updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
    });
    return daemon;
  }

  it("an admin restarts the daemon of either role, and the daemon launches the updater once in restart mode", async () => {
    const outcomes = [];
    for (const role of ["worker", "gateway"] as const) {
      const launcher = new FakeUpdaterLauncher();
      const daemon = await startRestartable(role, launcher);

      const first = await daemon.dispatch("daemon.restart", {}, operator);
      const second = await daemon.dispatch("daemon.restart", {}, operator);

      outcomes.push({ role, first, second, launches: launcher.launches.length });
      expect(launcher.launches[0]).toMatchObject({ restart: true, role, pid: process.pid });
    }
    expect(outcomes).toEqual([
      {
        role: "worker",
        first: { restarting: true },
        second: { restarting: true },
        launches: 1,
      },
      {
        role: "gateway",
        first: { restarting: true },
        second: { restarting: true },
        launches: 1,
      },
    ]);
  });

  it("a restart whose updater exits before the stop, or whose launch throws, leaves the daemon able to restart again, with no update failure and no update field", async () => {
    class ThrowingOnceLauncher extends FakeUpdaterLauncher {
      override async launch(
        ...arguments_: Parameters<FakeUpdaterLauncher["launch"]>
      ): ReturnType<FakeUpdaterLauncher["launch"]> {
        if (this.launches.length === 0) {
          this.launches.push(arguments_[0]);
          throw new Error("spawn EAGAIN");
        }
        return super.launch(...arguments_);
      }
    }
    const outcomes = [];
    for (const [name, launcher] of [
      ["the updater exits 1", new FakeUpdaterLauncher({ exit: 1 })],
      ["the launch throws", new ThrowingOnceLauncher()],
    ] as const) {
      const daemon = await startRestartable("worker", launcher);

      const first = await daemon.dispatch("daemon.restart", {}, operator).then(
        (answer) => answer,
        (error: unknown) => (error as { code: string }).code,
      );
      await expect.poll(() => launcher.launches.length).toBeGreaterThan(0);
      await daemon.dispatch("daemon.restart", {}, operator);
      const status = (await daemon.dispatch("status.get", {}, operator)) as {
        daemon: Record<string, unknown>;
      };
      const events = (await daemon.dispatch("events.replay", {}, operator)) as readonly {
        event: string;
      }[];

      outcomes.push({
        name,
        first,
        launches: launcher.launches.length,
        update: status.daemon.update,
        failures: events.filter((event) => event.event === "daemon.update-failed").length,
      });
    }

    expect(outcomes).toEqual([
      {
        name: "the updater exits 1",
        first: { restarting: true },
        launches: 2,
        update: null,
        failures: 0,
      },
      { name: "the launch throws", first: "INTERNAL", launches: 2, update: null, failures: 0 },
    ]);
  });

  it("a restart is refused while an update runs, an update is refused while a restart runs, a query is answered as before, and an agent is refused", async () => {
    const agent = { ...operator, principal: "agent", role: "agent" } as const;
    const answer = (call: Promise<unknown>) =>
      call.then(
        (value) => value,
        (error: unknown) => (error as { code: string }).code,
      );
    const request = {
      leaseId: "held",
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
      requesterId: "agent-1",
    } as const;

    const waiting = await startRestartable("worker", new FakeUpdaterLauncher());
    await waiting.dispatch("lease.request", request, agent);
    await waiting.dispatch("daemon.update", {}, operator);
    const restartWhileWaiting = await answer(waiting.dispatch("daemon.restart", {}, operator));

    const installing = await startRestartable("worker", new FakeUpdaterLauncher());
    await installing.dispatch("daemon.update", {}, operator);
    const restartWhileInstalling = await answer(
      installing.dispatch("daemon.restart", {}, operator),
    );

    const restarting = await startRestartable("gateway", new FakeUpdaterLauncher());
    await restarting.dispatch("daemon.restart", {}, operator);
    const updateWhileRestarting = await answer(restarting.dispatch("daemon.update", {}, operator));
    const query = await restarting.dispatch("daemon.update", { query: true }, operator);
    const restartAsAgent = await answer(restarting.dispatch("daemon.restart", {}, agent));

    expect({
      restartWhileWaiting,
      restartWhileInstalling,
      updateWhileRestarting,
      query: { started: query.started, update: query.update },
      restartAsAgent,
    }).toEqual({
      restartWhileWaiting: "DAEMON_UPDATING",
      restartWhileInstalling: "DAEMON_UPDATING",
      updateWhileRestarting: "DAEMON_STOPPING",
      query: { started: false, update: null },
      restartAsAgent: "FORBIDDEN",
    });
  });

  it("a restart is refused, with nothing launched, while config.json does not load, with one period between the config error and the refusal whether the error ends with one or not", async () => {
    const files = [
      { file: "{ not json", problem: (path: string) => `Invalid JSON in config file: ${path}.` },
      {
        file: '{"mode":"worker"}',
        problem: () =>
          '"mode" is no longer a config key. A daemon started with --gateway is a gateway; any other is a worker. Remove "mode" from config.json.',
      },
    ];
    const outcomes = [];
    const expected = [];
    for (const { file, problem } of files) {
      for (const role of ["worker", "gateway"] as const) {
        const launcher = new FakeUpdaterLauncher();
        const filesystem = new MemoryFilesystem();
        const directory = await mkdtemp(join(tmpdir(), "simlock-main-restart-config-"));
        temporaryDirectories.push(directory);
        const daemon = await startRestartable(role, launcher, filesystem, directory);
        const configPath = join(directory, "config.json");
        await filesystem.writeFileAtomic(configPath, file);

        const refused = await daemon.dispatch("daemon.restart", {}, operator).then(
          () => undefined,
          (error: unknown) => error as { code: string; message: string },
        );

        outcomes.push({
          file,
          role,
          code: refused?.code,
          message: refused?.message,
          launches: launcher.launches.length,
        });
        expected.push({
          file,
          role,
          code: "BAD_REQUEST",
          message: `config.json does not load: ${problem(configPath)} The daemon was not restarted.`,
          launches: 0,
        });
      }
    }
    expect(outcomes).toEqual(expected);
  });
});
