import { EventEmitter } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import {
  FakeDaemonLauncher,
  FakeServiceManager,
  launcherFor,
  LaunchdServiceManager,
  resolveDaemonSocketPath,
  serviceDefinition,
  ServiceFailedError,
  type ServiceManager,
  type ServiceState,
  TaskSchedulerServiceManager,
} from "../ports/service/index.js";
import { IpcError, MemoryIpcTransport } from "../ports/link/index.js";
import { type ProcessResult } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { SimlockError } from "../contract/errors/index.js";
import { PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import type { RestartRecord } from "../updater/index.js";
import { runCli, type CliEnvironment, type CliEnvironmentPorts } from "./index.js";
import {
  fakeClient,
  gibibyte,
  outputCapture,
  realCliEnvironmentPorts,
  runningDaemons,
  settle,
  startInMemoryDaemon,
  temporaryDirectories,
} from "./test-index.js";

afterEach(async () => {
  await Promise.all(runningDaemons.splice(0).map((daemon) => daemon.stop("test")));
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("CLI: daemon install (#830)", () => {
  const home = "/Users/me";
  const nodePath = "/opt/node/bin/node";
  const mainPath = "/opt/simlock/dist/daemon/main.js";

  async function install(options: {
    readonly argv: readonly string[];
    readonly role: "worker" | "gateway";
    readonly root: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly linux?: boolean;
    readonly user?: () => string;
  }): Promise<{
    readonly exitCode: number;
    readonly output: ReturnType<typeof outputCapture>;
    readonly serviceManager: FakeServiceManager;
  }> {
    const { root } = options;
    const dataDirectory = options.role === "gateway" ? join(root, "gateway") : root;
    const filesystem = new MemoryFilesystem();
    const ipcTransport = new MemoryIpcTransport();
    const serviceManager = new FakeServiceManager({
      ...(options.linux === true ? { manager: "systemd" as const } : {}),
      onInstall: async () => {
        await startInMemoryDaemon({
          adminTokenPath: join(dataDirectory, "admin.token"),
          filesystem,
          ipcTransport,
          socketPath: resolveDaemonSocketPath(dataDirectory),
        });
      },
    });
    const output = outputCapture(
      {
        filesystem,
        clock: new FakeClock(0),
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
        ipc: ipcTransport,
        launcher: new FakeDaemonLauncher(),
        daemonHome: { role: options.role, dataDirectory, gatewayPresent: false },
        homeDirectory: "/home/operator",
        workingDirectory: "/work/project",
        // why: the CLI looks for the daemon at the endpoint of its host platform, and this daemon listens on the one the host gives (a pipe on Windows).
        hostPlatform: process.platform,
        runTool: async () => ({ outcome: "not-found" }),
        service: {
          manager: serviceManager,
          platform: options.linux === true ? "linux" : "darwin",
          home: options.linux === true ? "/home/me" : home,
          user: options.user ?? (() => "me"),
          root,
          nodePath,
          mainPath,
        },
      },
      options.env,
    );
    const exitCode = await runCli(options.argv, output.environmentWith());
    return { exitCode, output, serviceManager };
  }

  it("an operator runs daemon install on macOS: the service is installed, the daemon answers, install prints the name, Daemon running and the hint, and --json prints the status and service", async () => {
    const cases = [
      {
        label: "worker, default home",
        argv: ["daemon", "install"],
        role: "worker" as const,
        root: join(home, ".simlock"),
        name: "com.callstack.simlock.worker",
        args: [mainPath],
        logPath: join(home, ".simlock", "daemon.log"),
      },
      {
        label: "gateway on a host with no gateway folder yet",
        argv: ["--gateway", "daemon", "install"],
        role: "gateway" as const,
        root: join(home, ".simlock"),
        name: "com.callstack.simlock.gateway",
        args: [mainPath, "--gateway"],
        logPath: join(home, ".simlock", "gateway", "daemon.log"),
      },
      {
        label: "another SIMLOCK_HOME",
        argv: ["daemon", "install"],
        role: "worker" as const,
        root: "/tmp/x",
        name: "com.callstack.simlock.worker.2e56aa",
        args: [mainPath],
        logPath: join("/tmp/x", "daemon.log"),
      },
    ];

    for (const testCase of cases) {
      const { exitCode, output, serviceManager } = await install(testCase);
      const label = testCase.label;
      expect(output.stderr, label).toBe("");
      expect(exitCode, label).toBe(0);
      expect(serviceManager.installs, label).toHaveLength(1);
      expect(serviceManager.installs[0], label).toMatchObject({
        name: testCase.name,
        path: join(home, "Library", "LaunchAgents", `${testCase.name}.plist`),
        command: nodePath,
        args: testCase.args,
        logPath: testCase.logPath,
      });
      expect(output.stdout.split("\n").slice(0, 2), label).toEqual([
        `Service installed: ${testCase.name} (launchd)`,
        "Daemon running",
      ]);
      expect(output.stdout.trimEnd().split("\n").at(-1), label).toBe(
        "To start after a reboot, turn on automatic login for this user.",
      );
    }

    const withShell = await install({
      argv: ["daemon", "install"],
      role: "worker",
      root: join(home, ".simlock"),
      env: { PATH: "/opt/bin:/usr/bin", JAVA_HOME: "/jdk", SIMLOCK_ADMIN_TOKEN: "secret" },
    });
    expect(withShell.exitCode, withShell.output.stderr).toBe(0);
    expect(withShell.serviceManager.installs[0]?.environment).toEqual({
      SIMLOCK_HOME: join(home, ".simlock"),
      PATH: "/opt/bin:/usr/bin",
      JAVA_HOME: "/jdk",
    });

    const json = await install({
      argv: ["daemon", "install", "--json"],
      role: "worker",
      root: join(home, ".simlock"),
    });
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.output.stdout)).toEqual({
      status: "installed",
      service: {
        state: "installed",
        manager: "launchd",
        name: "com.callstack.simlock.worker",
        path: join(home, "Library", "LaunchAgents", "com.callstack.simlock.worker.plist"),
      },
    });
  });

  it("an operator on Linux runs daemon install: the unit lands in the user config directory, and install prints systemd and the linger hint", async () => {
    const cases = [
      {
        label: "default config directory",
        env: {},
        unit: join(
          "/home/me",
          ".config",
          "systemd",
          "user",
          "com.callstack.simlock.worker.service",
        ),
      },
      {
        label: "absolute XDG_CONFIG_HOME",
        env: { XDG_CONFIG_HOME: "/xdg" },
        unit: join("/xdg", "systemd", "user", "com.callstack.simlock.worker.service"),
      },
    ];
    for (const { label, env, unit } of cases) {
      const { exitCode, output, serviceManager } = await install({
        argv: ["daemon", "install"],
        role: "worker",
        root: join("/home/me", ".simlock"),
        env,
        linux: true,
      });

      expect(output.stderr, label).toBe("");
      expect(exitCode, label).toBe(0);
      expect(serviceManager.installs[0]?.path, label).toBe(unit);
      expect(output.stdout.split("\n").slice(0, 2), label).toEqual([
        "Service installed: com.callstack.simlock.worker (systemd)",
        "Daemon running",
      ]);
      expect(output.stdout.trimEnd().split("\n").at(-1), label).toBe(
        "To start after a reboot without logging in, run: loginctl enable-linger me",
      );
    }

    // why: a uid with no passwd entry makes the user lookup throw; install must still succeed.
    const unknownUser = (): string => {
      throw new Error("ENOENT: no passwd entry for uid 1234");
    };
    const lookupFails = await install({
      argv: ["daemon", "install"],
      role: "worker",
      root: join("/home/me", ".simlock"),
      linux: true,
      user: unknownUser,
    });
    expect(lookupFails.output.stderr).toBe("");
    expect(lookupFails.exitCode).toBe(0);
    expect(lookupFails.output.stdout.trimEnd().split("\n").at(-1)).toBe(
      "To start after a reboot without logging in, run: loginctl enable-linger <user>",
    );
  });

  async function runWithService(options: {
    readonly argv: readonly string[];
    readonly running: boolean;
    readonly socketHeldPolls: number;
    readonly state?: ServiceState;
    readonly refuse?: boolean;
    readonly manager?: "launchd" | "systemd";
    readonly role?: "worker" | "gateway";
    readonly user?: string;
    readonly windowSettings?: readonly string[];
    readonly refusal?: string;
    readonly query?: () => Promise<{ readonly update: unknown }>;
    readonly updatingTo?: string;
    readonly restartEndsAt?: number;
    /** why: a restart asked for just before the stop names itself only after it, and starts the daemon again. */
    readonly restartUndoesStop?: boolean;
    readonly updatingSince?: number;
    /** why: a daemon that lost the race to start takes the socket once the stopped one is gone. */
    readonly replacedBy?: "one more" | "ever more";
    /** why: a stopping daemon that waits for a silent peer has closed the stop's connection, holds its socket and drops every new one. */
    readonly closesForMs?: number;
    /** why: an update that waited for its leases begins while the user types the sudo password. */
    readonly updatingFromPrepare?: string;
  }): Promise<{
    readonly exitCode: number;
    readonly output: ReturnType<typeof outputCapture>;
    readonly stops: number;
    readonly stoppedAt: number | undefined;
    readonly prepares: number;
    readonly serviceManager: FakeServiceManager;
    readonly clock: FakeClock;
  }> {
    const root = join(home, ".simlock");
    let prepares = 0;
    const clock = new FakeClock(0);
    const serviceManager = new FakeServiceManager({
      ...(options.state === undefined ? {} : { state: options.state }),
      ...(options.manager === undefined ? {} : { manager: options.manager }),
      onPrepare: () => {
        prepares += 1;
        if (options.refusal !== undefined) throw new ServiceFailedError(options.refusal);
      },
    });
    let stops = 0;
    let stoppedAt: number | undefined;
    let polls = 0;
    const closing = (): boolean =>
      stops === 1 && clock.now() < (stoppedAt ?? 0) + (options.closesForMs ?? 0);
    const connectExistingAdmin: CliEnvironment["connectExistingAdmin"] = async (
      resolveCredential,
    ) => {
      await resolveCredential();
      if (!options.running)
        throw new IpcError("endpoint-not-found", "No IPC endpoint yet", undefined);
      if (options.refuse === true) {
        throw new SimlockError("FORBIDDEN", "protocol", "The admin token was rejected", {});
      }
      if (closing()) {
        throw new SimlockError(
          "DAEMON_CONNECTION_LOST",
          "transport",
          "Daemon connection closed",
          {},
        );
      }
      // why: a stopping daemon refuses new connections while it still holds its socket.
      const again =
        options.replacedBy === "ever more" ||
        ((options.restartUndoesStop === true || options.replacedBy === "one more") && stops === 1);
      if (stops > 0 && !again) {
        throw new IpcError("connection-refused", "Connection refused", undefined);
      }
      let lost: (() => void) | undefined;
      return fakeClient({
        onConnectionLost: (listener) => {
          lost = () => listener(new SimlockError("DAEMON_CONNECTION_LOST", "transport", "", {}));
          return () => undefined;
        },
        updateDaemon: (async () => {
          setImmediate(() => clock.advance(1_000));
          if (options.query === undefined) return { update: null };
          return options.query();
        }) as never,
        stopDaemon: async () => {
          stops += 1;
          stoppedAt = clock.now();
          if (options.replacedBy !== undefined || options.closesForMs !== undefined) lost?.();
          return { stopping: true };
        },
      });
    };
    const output = outputCapture();
    const environment = output.environmentWith({
      clock,
      daemonHome: { role: "worker", dataDirectory: root, gatewayPresent: false },
      connectExistingAdmin,
      daemonEndpointPresent: async () => {
        if (stops === 0) return options.running;
        if (closing()) return true;
        if (options.replacedBy === "ever more") return true;
        if (options.replacedBy === "one more" && stops === 1) return true;
        polls += 1;
        return polls <= options.socketHeldPolls;
      },
      readAdminTokenFile: async () => "admin-token",
      sleep: async (milliseconds) => {
        clock.advance(milliseconds);
      },
      service: {
        manager: serviceManager,
        platform: "darwin",
        user: () => options.user ?? "me",
        checkConfig: async () => {},
        home: "/Users/me",
        windowSettings: async () => options.windowSettings ?? [],
        restart: async () => {
          const undoing = options.restartUndoesStop === true && stops === 1;
          const endsAt = undoing ? (stoppedAt ?? 0) + 2_000 : (options.restartEndsAt ?? 0);
          return clock.now() < endsAt ? { pid: 7, live: true } : undefined;
        },
        updater: async () => {
          const started =
            options.updatingSince === undefined
              ? prepares > 0
              : clock.now() >= options.updatingSince;
          const to = options.updatingTo ?? (started ? options.updatingFromPrepare : undefined);
          return to === undefined ? undefined : { to };
        },
        definition: async () =>
          serviceDefinition({
            ...(options.manager === undefined ? {} : { manager: options.manager }),
            role: options.role ?? "worker",
            root,
            dataDirectory: root,
            home,
            nodePath,
            mainPath,
            env: {},
          }),
      },
    });
    const exitCode = await runCli(options.argv, environment);
    return { exitCode, output, stops, stoppedAt, prepares, serviceManager, clock };
  }

  it('daemon stop with no socket exits 0 and prints Daemon not running; with --json it prints {"status":"not-running"}', async () => {
    const text = await runWithService({
      argv: ["daemon", "stop"],
      running: false,
      socketHeldPolls: 0,
    });
    expect(text.output.stderr).toBe("");
    expect(text.exitCode).toBe(0);
    expect(text.output.stdout).toBe("Daemon not running\n");

    const json = await runWithService({
      argv: ["daemon", "stop", "--json"],
      running: false,
      socketHeldPolls: 0,
    });
    expect(json.output.stderr).toBe("");
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.output.stdout)).toEqual({ status: "not-running" });
  });

  it("daemon stop says that an update past its wait will start the daemon again, also when only its updater is left to tell, and prints as before for any other answer, a query that fails or never answers, and --json", async () => {
    const at = (stage: string) => async () => ({ update: { stage, to: "0.7.0", leases: 1 } });
    const notice = (stage: string) =>
      `Daemon stopping\nAn update to 0.7.0 is ${stage} and will start the daemon again.\n`;
    for (const { name, query, json, stdout, updatingTo } of [
      {
        name: "a daemon started again during the install",
        query: async () => ({ update: null }),
        updatingTo: "0.7.0",
        stdout: notice("running"),
      },
      { name: "installing", query: at("installing"), stdout: notice("installing") },
      { name: "restarting", query: at("restarting"), stdout: notice("installed") },
      { name: "waiting", query: at("waiting"), stdout: "Daemon stopping\n" },
      { name: "none", query: async () => ({ update: null }), stdout: "Daemon stopping\n" },
      {
        name: "failed",
        query: () => Promise.reject(new Error("unknown operation")),
        stdout: "Daemon stopping\n",
      },
      {
        name: "silent",
        query: () => new Promise<never>(() => undefined),
        stdout: "Daemon stopping\n",
      },
      { name: "json", json: true, query: at("installing"), stdout: '{"status":"stopping"}\n' },
    ]) {
      const result = await runWithService({
        argv: ["daemon", "stop", ...(json === true ? ["--json"] : [])],
        running: true,
        socketHeldPolls: 1,
        query,
        ...(updatingTo === undefined ? {} : { updatingTo }),
      });
      expect(result, name).toMatchObject({ exitCode: 0, stops: 1, output: { stdout, stderr: "" } });
    }
  });

  it("daemon stop and daemon uninstall during a restart say so, wait for it to end and only then stop the daemon, and with --json print as before", async () => {
    const base = {
      running: true,
      socketHeldPolls: 0,
      state: { state: "installed", path: "/x.plist" } as const,
      restartEndsAt: 2_000,
    };
    const waiting = "A restart is running; waiting for it to end.\n";
    for (const [command, printed] of [
      ["stop", "Daemon stopping\n"],
      ["uninstall", "Daemon stopping\nService removed: "],
    ] as const) {
      const text = await runWithService({ ...base, argv: ["daemon", command] });
      expect(text, command).toMatchObject({ exitCode: 0, stops: 1 });
      expect(text.stoppedAt, command).toBeGreaterThanOrEqual(2_000);
      expect(text.output.stdout, command).toContain(`${waiting}${printed}`);
      const json = await runWithService({ ...base, argv: ["daemon", command, "--json"] });
      expect(json.output.stdout, command).not.toContain("restart");
      expect(json.stoppedAt, command).toBeGreaterThanOrEqual(2_000);
    }
  });

  it("daemon stop beside a restart that names itself only after the stop waits for it and stops the daemon it started", async () => {
    expect(
      await runWithService({
        argv: ["daemon", "stop"],
        running: true,
        socketHeldPolls: 3,
        restartUndoesStop: true,
      }),
    ).toMatchObject({
      exitCode: 0,
      stops: 2,
      output: {
        stdout: "A restart is running; waiting for it to end.\nDaemon stopping\n",
      },
    });
  });

  it("daemon stop also stops a daemon that takes the socket when the stopped one is gone, and fails when daemons keep coming", async () => {
    const stop = { argv: ["daemon", "stop"], running: true, socketHeldPolls: 0 };
    const once = await runWithService({ ...stop, replacedBy: "one more" });
    expect(once).toMatchObject({ exitCode: 0, stops: 2, output: { stdout: "Daemon stopping\n" } });
    expect(once.clock.now()).toBeLessThan(10_000);
    const ever = await runWithService({ ...stop, replacedBy: "ever more" });
    expect(ever.exitCode).toBe(1);
    expect(ever.output.stderr).toContain("Another daemon started each time");
  });

  it("daemon stop and daemon uninstall wait for a daemon that drops new connections while a silent peer holds up its end, and then stop the one that takes the socket", async () => {
    const slow = {
      running: true,
      socketHeldPolls: 0,
      state: { state: "installed", path: "/x.plist" } as const,
      closesForMs: 10_000,
    };
    for (const command of ["stop", "uninstall"]) {
      for (const [stops, replacedBy] of [
        [1, {}],
        [2, { replacedBy: "one more" }],
      ] as const) {
        const ended = await runWithService({ ...slow, ...replacedBy, argv: ["daemon", command] });
        expect(ended, `${command} ${stops}`).toMatchObject({ exitCode: 0, stops });
        expect(ended.output.stderr, command).toBe("");
        expect(ended.clock.now(), command).toBeGreaterThanOrEqual(10_000);
      }
    }
  });

  it("daemon uninstall is refused when an update begins while it waits for a restart to end", async () => {
    const waiting = {
      argv: ["daemon", "uninstall"],
      running: true,
      socketHeldPolls: 0,
      state: { state: "installed", path: "/x.plist" } as const,
      restartEndsAt: 60_000,
      updatingFromPrepare: "0.7.0",
    };
    expect(await runWithService({ ...waiting, updatingSince: Infinity })).toMatchObject({
      exitCode: 0,
      stops: 1,
    });
    const refused = await runWithService({ ...waiting, updatingSince: 50_000 });
    expect(refused).toMatchObject({ exitCode: 1, stops: 0, prepares: 1 });
    expect(refused.output.stderr).toContain('"code":"DAEMON_UPDATING"');
  });

  it("daemon uninstall asks the running daemon too: it is refused before the password while an update installs or restarts, and goes on when that daemon says no such thing or nothing", async () => {
    const state: ServiceState = { state: "installed", path: "/x.plist" };
    const at = (stage: string) => async () => ({ update: { stage, to: "0.7.0", leases: 1 } });
    for (const { name, query, refused } of [
      { name: "installing", query: at("installing"), refused: true },
      { name: "restarting", query: at("restarting"), refused: true },
      { name: "waiting", query: at("waiting"), refused: false },
      { name: "failed", query: () => Promise.reject(new Error("no")), refused: false },
      { name: "silent", query: () => new Promise<never>(() => undefined), refused: false },
    ]) {
      const result = await runWithService({
        argv: ["daemon", "uninstall"],
        running: true,
        socketHeldPolls: 0,
        state,
        query,
      });
      expect(result, name).toMatchObject(
        refused ? { exitCode: 1, stops: 0, prepares: 0 } : { exitCode: 0, stops: 1, prepares: 1 },
      );
      expect(result.serviceManager.uninstalls, name).toHaveLength(refused ? 0 : 1);
    }
  });

  it("daemon uninstall changes nothing while an update runs, with or without a daemon, and names the update", async () => {
    const state: ServiceState = { state: "installed", path: "/x.plist" };
    for (const running of [true, false]) {
      const base = { argv: ["daemon", "uninstall"], running, socketHeldPolls: 0, state };
      expect((await runWithService(base)).serviceManager.uninstalls).toHaveLength(1);
      const begunLate = await runWithService({ ...base, updatingFromPrepare: "0.7.0" });
      expect(begunLate).toMatchObject({ exitCode: 1, stops: 0, prepares: 1 });
      expect(begunLate.serviceManager.uninstalls).toEqual([]);
      const refused = await runWithService({ ...base, updatingTo: "0.7.0" });
      expect(refused).toMatchObject({ exitCode: 1, stops: 0, prepares: 0 });
      expect(refused.serviceManager.uninstalls).toEqual([]);
      expect(JSON.parse(refused.output.stderr).error).toEqual({
        code: "DAEMON_UPDATING",
        message:
          "An update to 0.7.0 is running and starts the daemon again. The service was not removed. Run this again when the update has ended.",
      });
    }
  });

  it("daemon uninstall finds the updater of its own role in the root folder, and is not held by the other role's", async () => {
    const root = "/Users/me/.simlock";
    const outcomes = [];
    for (const [role, updating] of [
      ["worker", "worker"],
      ["worker", "gateway"],
      ["gateway", "gateway"],
    ] as const) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(root);
      // why: this test's own pid is alive on every platform, and its command line is not read, so it may be an updater.
      await filesystem.writeFileAtomic(
        `${root}/updater.json`,
        JSON.stringify({ pid: process.pid, role: updating, to: "0.7.0" }),
      );
      const serviceManager = new FakeServiceManager({
        state: { state: "installed", path: "/x.plist" },
      });
      const output = outputCapture({
        filesystem,
        clock: new FakeClock(0),
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
        ipc: new MemoryIpcTransport(),
        launcher: new FakeDaemonLauncher(),
        daemonHome: {
          role,
          dataDirectory: role === "gateway" ? join(root, "gateway") : root,
          gatewayPresent: role === "gateway",
        },
        homeDirectory: "/home/operator",
        workingDirectory: "/work/project",
        hostPlatform: process.platform,
        runTool: async () => ({ outcome: "not-found" }),
        processRunner: {
          run: async () => ({ code: 1, stdout: "", stderr: "" }),
          spawn: () => {
            throw new Error("nothing is spawned");
          },
          spawnStreaming: () => {
            throw new Error("nothing is spawned");
          },
        },
        service: {
          manager: serviceManager,
          platform: "darwin",
          home,
          user: () => "me",
          root,
          nodePath,
          mainPath,
        },
      });
      const argv = [...(role === "gateway" ? ["--gateway"] : []), "daemon", "uninstall"];
      const exitCode = await runCli(argv, output.environmentWith());
      outcomes.push({ exitCode, uninstalls: serviceManager.uninstalls.length });
    }
    expect(outcomes).toEqual([
      { exitCode: 1, uninstalls: 0 },
      { exitCode: 0, uninstalls: 1 },
      { exitCode: 1, uninstalls: 0 },
    ]);
  });

  it("daemon uninstall removes the service", async () => {
    const installedState: ServiceState = {
      state: "installed",
      path: "/Users/me/Library/LaunchAgents/com.callstack.simlock.worker.plist",
    };
    const name = "com.callstack.simlock.worker";
    const cases = [
      {
        label: "installed",
        argv: ["daemon", "uninstall"],
        state: installedState,
        stdout: `Service removed: ${name} (launchd)\n`,
        removed: 1,
      },
      {
        label: "installed, --json",
        argv: ["daemon", "uninstall", "--json"],
        state: installedState,
        json: { status: "removed", service: { state: "not-installed", manager: "launchd", name } },
        removed: 1,
      },
      {
        label: "installed, a daemon running, --json",
        argv: ["daemon", "uninstall", "--json"],
        state: installedState,
        running: true,
        json: {
          status: "removed",
          stopped: true,
          service: { state: "not-installed", manager: "launchd", name },
        },
        removed: 1,
      },
      {
        label: "installed, gateway flag, no gateway folder",
        argv: ["--gateway", "daemon", "uninstall"],
        state: installedState,
        stdout: `Service removed: ${name} (launchd)\n`,
        removed: 1,
      },
      {
        label: "installed at boot",
        argv: ["daemon", "uninstall"],
        state: { ...installedState, name: `${name}.u501`, atBoot: true } as ServiceState,
        stdout: `Service removed: ${name}.u501 (launchd)\n`,
        removed: 1,
      },
      {
        label: "not installed",
        argv: ["daemon", "uninstall"],
        state: { state: "not-installed" } as ServiceState,
        stdout: `Service not installed: ${name}\n`,
        removed: 0,
      },
      {
        label: "not installed, --json",
        argv: ["daemon", "uninstall", "--json"],
        state: { state: "not-installed" } as ServiceState,
        json: {
          status: "not-installed",
          service: { state: "not-installed", manager: "launchd", name },
        },
        removed: 0,
      },
    ];
    for (const testCase of cases) {
      const result = await runWithService({
        argv: testCase.argv,
        running: testCase.running ?? false,
        socketHeldPolls: 0,
        state: testCase.state,
      });
      expect(result.output.stderr, testCase.label).toBe("");
      expect(result.exitCode, testCase.label).toBe(0);
      expect(result.serviceManager.uninstalls, testCase.label).toHaveLength(testCase.removed);
      if (testCase.json === undefined)
        expect(result.output.stdout, testCase.label).toBe(testCase.stdout);
      else expect(JSON.parse(result.output.stdout), testCase.label).toEqual(testCase.json);
    }
  });

  it("daemon install --at-boot installs the LaunchDaemon as the user, prints that it starts before anyone logs in, and --json marks it at boot", async () => {
    const text = await runWithService({
      argv: ["daemon", "install", "--at-boot"],
      running: false,
      socketHeldPolls: 0,
    });
    expect(text.exitCode).toBe(0);
    expect(text.serviceManager.installOptions).toEqual([
      { atBoot: { user: "me", home: "/Users/me" } },
    ]);
    expect(text.output.stdout.split("\n")[0]).toBe(
      "Service installed: com.callstack.simlock.worker.u501 (launchd at boot)",
    );
    expect(text.output.stdout.trimEnd().split("\n").at(-1)).toBe(
      "It starts after a reboot, before anyone logs in.",
    );

    const json = await runWithService({
      argv: ["daemon", "install", "--at-boot", "--json"],
      running: false,
      socketHeldPolls: 0,
    });
    expect(JSON.parse(json.output.stdout.trim().split("\n").at(-1) ?? "")).toMatchObject({
      status: "installed",
      service: {
        state: "installed",
        manager: "launchd",
        atBoot: true,
        name: "com.callstack.simlock.worker.u501",
        path: "/Library/LaunchDaemons/com.callstack.simlock.worker.u501.plist",
      },
    });
  });

  it("daemon install with no flag keeps a service that starts at boot, and --at-login switches it back", async () => {
    const state: ServiceState = {
      state: "installed",
      name: "com.callstack.simlock.worker.u501",
      path: "/Library/LaunchDaemons/com.callstack.simlock.worker.u501.plist",
      atBoot: true,
    };
    const again = { running: false, socketHeldPolls: 0, state };
    const kept = await runWithService({ argv: ["daemon", "install"], ...again });
    expect(kept.exitCode).toBe(0);
    expect(kept.output.stdout).toContain("(launchd at boot)");
    expect(kept.serviceManager.installOptions).toEqual([
      { atBoot: { user: "me", home: "/Users/me" } },
    ]);

    const switched = await runWithService({ argv: ["daemon", "install", "--at-login"], ...again });
    expect(switched.exitCode).toBe(0);
    expect(switched.output.stdout).toContain(
      "Service installed: com.callstack.simlock.worker (launchd)",
    );
    expect(switched.serviceManager.installOptions).toEqual([{}]);
  });

  it("an install or an uninstall the service manager refuses leaves the running daemon alone", async () => {
    for (const command of ["install", "uninstall"]) {
      const result = await runWithService({
        argv: ["daemon", command],
        running: true,
        socketHeldPolls: 0,
        state: { state: "installed", path: "/x.plist" },
        refusal: "sudo -v failed: Sorry, try again.",
      });
      expect(result.exitCode, command).toBe(1);
      expect(result.output.stderr, command).toContain("SERVICE_FAILED");
      expect(result.output.stderr, command).toContain("Sorry, try again.");
      expect(result.stops, `${command}: the daemon keeps running`).toBe(0);
      expect(result.serviceManager.installs, command).toEqual([]);
      expect(result.serviceManager.uninstalls, command).toEqual([]);
    }
  });

  it("daemon install --at-boot is a usage error that changes nothing on Linux, for a gateway, as root, with simulator windows, and on another subcommand", async () => {
    const cases = [
      {
        label: "Linux",
        options: { manager: "systemd" as const },
        message: "--at-boot is supported on macOS only",
      },
      {
        label: "--at-login on Linux",
        argv: ["daemon", "install", "--at-login"],
        options: { manager: "systemd" as const },
        message: "--at-login is supported on macOS only",
      },
      {
        label: "both",
        argv: ["daemon", "install", "--at-boot", "--at-login"],
        options: {},
        message: "not both",
      },
      {
        label: "gateway",
        options: { role: "gateway" as const },
        message: "--at-boot installs a worker's service only",
      },
      { label: "root", options: { user: "root" }, message: "not as root" },
      {
        label: "windows",
        options: { windowSettings: ["ios.simulator.headless", "android.emulator.headless"] },
        message: "--at-boot needs ios.simulator.headless and android.emulator.headless true",
      },
    ];
    for (const testCase of cases) {
      const result = await runWithService({
        argv: testCase.argv ?? ["daemon", "install", "--at-boot"],
        running: true,
        socketHeldPolls: 0,
        ...testCase.options,
      });
      expect(result.exitCode, testCase.label).toBe(2);
      expect(result.output.stderr, testCase.label).toContain(testCase.message);
      expect(result.serviceManager.installs, testCase.label).toEqual([]);
      expect(result.stops, `${testCase.label}: the daemon keeps running`).toBe(0);
    }
    const stop = await runWithService({
      argv: ["daemon", "stop", "--at-boot"],
      running: true,
      socketHeldPolls: 0,
    });
    expect(stop.exitCode).toBe(2);
    expect(stop.output.stderr).toContain("--at-boot applies only to install");
  });

  it("daemon install stops a running daemon first and waits until its socket is released, even while it refuses connections", async () => {
    const none = await runWithService({
      argv: ["daemon", "install"],
      running: false,
      socketHeldPolls: 0,
    });
    expect(none.exitCode).toBe(0);
    expect(none.stops).toBe(0);
    expect(none.output.stdout).not.toContain("Stopped");

    const running = await runWithService({
      argv: ["daemon", "install"],
      running: true,
      socketHeldPolls: 3,
    });
    expect(running.exitCode).toBe(0);
    expect(running.stops).toBe(1);
    expect(running.output.stdout.split("\n").slice(0, 2)).toEqual([
      "Stopped the running daemon; leases are kept.",
      "Service installed: com.callstack.simlock.worker (launchd)",
    ]);

    const json = await runWithService({
      argv: ["daemon", "install", "--json"],
      running: true,
      socketHeldPolls: 0,
    });
    expect(JSON.parse(json.output.stdout)).toMatchObject({ status: "installed", stopped: true });

    const stubborn = await runWithService({
      argv: ["daemon", "install"],
      running: true,
      socketHeldPolls: Number.POSITIVE_INFINITY,
    });
    expect(stubborn.exitCode).toBe(1);
    expect(JSON.parse(stubborn.output.stderr)).toEqual({
      error: {
        code: "SERVICE_FAILED",
        message: "The running daemon did not stop within 300 s.",
      },
    });
    expect(stubborn.serviceManager.installs).toEqual([]);
    expect(stubborn.clock.now()).toBeGreaterThanOrEqual(300_000);
    expect(stubborn.clock.now()).toBeLessThan(301_000);

    const refused = await runWithService({
      argv: ["daemon", "install"],
      running: true,
      socketHeldPolls: 0,
      refuse: true,
    });
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.output.stderr)).toEqual({
      error: { code: "FORBIDDEN", message: "The admin token was rejected" },
    });
    expect(refused.serviceManager.installs).toEqual([]);

    const uninstall = await runWithService({
      argv: ["daemon", "uninstall"],
      running: true,
      socketHeldPolls: 3,
      state: { state: "installed", path: "/Users/me/Library/LaunchAgents/x.plist" },
    });
    expect(uninstall.exitCode).toBe(0);
    expect(uninstall.stops).toBe(1);
    expect(uninstall.output.stdout.split("\n").slice(0, 2)).toEqual([
      "Daemon stopping",
      "Service removed: com.callstack.simlock.worker (launchd)",
    ]);
  });
});

describe("CLI: daemon install with a config the CLI refuses (#1760)", () => {
  it("daemon install --at-boot reads config.json: exit 2 naming each setting that shows devices in a window, or the value the CLI refuses", async () => {
    const root = "/Users/me/.simlock";
    const cases = [
      {
        config: { ios: { simulator: { headless: false } } },
        message: "--at-boot needs ios.simulator.headless true",
      },
      {
        config: { android: { emulator: { headless: false } } },
        message: "--at-boot needs android.emulator.headless true",
      },
      {
        config: { ios: { simulator: { headless: "no" } } },
        message: "Invalid config value",
      },
    ];
    for (const { config, message } of cases) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(root);
      await filesystem.writeFileAtomic(join(root, "config.json"), JSON.stringify(config));
      const serviceManager = new FakeServiceManager();
      const output = outputCapture({
        filesystem,
        clock: new FakeClock(0),
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
        ipc: new MemoryIpcTransport(),
        launcher: new FakeDaemonLauncher(),
        daemonHome: { role: "worker", dataDirectory: root, gatewayPresent: false },
        homeDirectory: "/Users/me",
        workingDirectory: "/work/project",
        hostPlatform: "linux",
        runTool: async () => ({ outcome: "not-found" }),
        service: {
          manager: serviceManager,
          platform: "darwin",
          home: "/Users/me",
          user: () => "me",
          root,
          nodePath: "/opt/node/bin/node",
          mainPath: "/opt/simlock/dist/daemon/main.js",
        },
      });

      const exitCode = await runCli(["daemon", "install", "--at-boot"], output.environmentWith());

      expect(output.stderr, message).toContain(message);
      expect(output.stderr, message).toContain('"USAGE"');
      expect(exitCode, message).toBe(2);
      expect(serviceManager.installs, message).toEqual([]);
    }
  });

  it("daemon install with a config.json the CLI refuses exits 2 with the config error and installs no service, on launchd, systemd and Task Scheduler", async () => {
    const managers = [
      { manager: "launchd", platform: "darwin" },
      { manager: "systemd", platform: "linux" },
      { manager: "task-scheduler", platform: "win32" },
    ] as const;
    const configs = [
      { label: "accepted", maxDevices: 2, daemonRunning: false },
      { label: "refused", maxDevices: 0, daemonRunning: false },
      { label: "refused, a daemon running", maxDevices: 0, daemonRunning: true },
    ];
    for (const { manager, platform } of managers) {
      for (const { label: configLabel, maxDevices, daemonRunning } of configs) {
        const label = `${manager}, ${configLabel} config`;
        const root = "/Users/me/.simlock";
        const filesystem = new MemoryFilesystem();
        await filesystem.mkdirp(root);
        await filesystem.writeFileAtomic(
          join(root, "config.json"),
          JSON.stringify({ capacity: { config: { limits: { android: { maxDevices } } } } }),
        );
        const ipcTransport = new MemoryIpcTransport();
        if (daemonRunning) {
          await startInMemoryDaemon({
            adminTokenPath: join(root, "admin.token"),
            filesystem,
            ipcTransport,
            socketPath: resolveDaemonSocketPath(root, "linux"),
          });
        }
        // why: a daemon the service starts on a config it refuses exits at once and never answers.
        const serviceManager = new FakeServiceManager({
          manager,
          onInstall: async () => {
            if (maxDevices === 0) return;
            await startInMemoryDaemon({
              adminTokenPath: join(root, "admin.token"),
              filesystem,
              ipcTransport,
              socketPath: resolveDaemonSocketPath(root, "linux"),
            });
          },
        });
        const output = outputCapture({
          filesystem,
          clock: new FakeClock(0),
          systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
          ipc: ipcTransport,
          launcher: new FakeDaemonLauncher(),
          daemonHome: { role: "worker", dataDirectory: root, gatewayPresent: false },
          homeDirectory: "/Users/me",
          workingDirectory: "/work/project",
          hostPlatform: "linux",
          runTool: async () => ({ outcome: "not-found" }),
          service: {
            manager: serviceManager,
            platform,
            home: "/Users/me",
            user: () => "me",
            root,
            nodePath: "/opt/node/bin/node",
            mainPath: "/opt/simlock/dist/daemon/main.js",
          },
        });

        const exitCode = await runCli(["daemon", "install"], output.environmentWith());

        if (maxDevices === 0) {
          expect(JSON.parse(output.stderr.trim()), label).toEqual({
            error: {
              code: "USAGE",
              message:
                'Invalid config value for "capacity.config.limits.android.maxDevices": expected a positive integer',
            },
          });
          expect(exitCode, label).toBe(2);
          expect(serviceManager.installs, label).toEqual([]);
          if (daemonRunning) {
            // why: the config check comes before the stop, so a refused config leaves the daemon running.
            const status = await runCli(["daemon", "status", "--json"], output.environmentWith());
            expect(status, label).toBe(0);
            expect(JSON.parse(output.stdout.trim().split("\n").at(-1) ?? ""), label).toHaveProperty(
              "leases",
            );
          }
        } else {
          expect(output.stderr, label).toBe("");
          expect(exitCode, label).toBe(0);
          expect(serviceManager.installs, label).toHaveLength(1);
        }
      }
    }
  });
});

describe("CLI: a start goes through the service (#830)", () => {
  it("daemon start and a command's auto-start ask a loaded service to start the daemon and spawn nothing", async () => {
    const home = "/Users/me";
    const root = join(home, ".simlock");
    const cases = [
      { label: "daemon start", argv: ["daemon", "start", "--json"] },
      { label: "a command's auto-start", argv: ["status", "--json"] },
    ];
    for (const testCase of cases) {
      const filesystem = new MemoryFilesystem();
      const ipcTransport = new MemoryIpcTransport();
      const serviceManager = new FakeServiceManager({
        state: { state: "installed", path: "/Users/me/Library/LaunchAgents/x.plist" },
        onStart: async () => {
          await startInMemoryDaemon({
            adminTokenPath: join(root, "admin.token"),
            filesystem,
            ipcTransport,
            socketPath: resolveDaemonSocketPath(root),
          });
        },
      });
      const spawner = new FakeDaemonLauncher(() => undefined, {
        exit: { code: 1, signal: null },
      });
      const notices: string[] = [];
      const output = outputCapture({
        filesystem,
        clock: new FakeClock(0),
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
        ipc: ipcTransport,
        launcher: launcherFor({
          role: "worker",
          root,
          dataDirectory: root,
          mainPath: "/opt/simlock/dist/daemon/main.js",
          nodePath: "/opt/node/bin/node",
          home,
          env: {},
          serviceManager,
          notify: (line) => notices.push(line),
          spawner,
        }),
        daemonHome: { role: "worker", dataDirectory: root, gatewayPresent: false },
        homeDirectory: "/home/operator",
        workingDirectory: "/work/project",
        // why: the CLI looks for the daemon at the endpoint of its host platform, and this daemon listens on the one the host gives (a pipe on Windows).
        hostPlatform: process.platform,
        runTool: async () => ({ outcome: "not-found" }),
      });

      const exitCode = await runCli(testCase.argv, output.environmentWith());

      expect(exitCode, testCase.label).toBe(0);
      expect(serviceManager.starts, testCase.label).toHaveLength(1);
      expect(serviceManager.starts[0]?.name, testCase.label).toBe("com.callstack.simlock.worker");
      expect(spawner.launches, testCase.label).toBe(0);
      expect(notices, testCase.label).toEqual([]);
    }
  });
});

describe("CLI: a start through a service that fails (#830)", () => {
  it("fails at the 20 s deadline with DAEMON_STARTUP_FAILED and the daemon.log lines written since the start", async () => {
    const startError =
      '{"message":"Daemon failed to start","fields":{"message":"EADDRINUSE: socket taken"}}\n';
    const cases = [
      { label: "the log holds the start error", written: startError, expected: "EADDRINUSE" },
      { label: "empty log", written: "", expected: undefined },
      {
        label: "25 lines: the last 20 are kept",
        written: Array.from({ length: 25 }, (_, index) => `line ${String(index + 1)}\n`).join(""),
        expected: "line 6\n",
        notExpected: "line 5\n",
      },
    ];
    for (const testCase of cases) {
      const directory = await mkdtemp(join(tmpdir(), "simlock-service-start-"));
      try {
        const logPath = join(directory, "daemon.log");
        await writeFile(logPath, "older line\n");
        const clock = new FakeClock(0);
        const serviceManager = new FakeServiceManager({
          state: { state: "installed", path: "/Users/me/Library/LaunchAgents/x.plist" },
          onStart: async () => {
            await appendFile(logPath, testCase.written);
          },
        });
        const output = outputCapture({
          filesystem: new MemoryFilesystem(),
          clock,
          systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
          ipc: new MemoryIpcTransport(),
          launcher: launcherFor({
            role: "worker",
            root: directory,
            dataDirectory: directory,
            mainPath: "/opt/simlock/dist/daemon/main.js",
            nodePath: "/opt/node/bin/node",
            home: "/Users/me",
            env: {},
            serviceManager,
            notify: () => undefined,
            spawner: new FakeDaemonLauncher(),
          }),
          daemonHome: { role: "worker", dataDirectory: directory, gatewayPresent: false },
          homeDirectory: "/home/operator",
          workingDirectory: "/work/project",
          hostPlatform: "linux",
          runTool: async () => ({ outcome: "not-found" }),
        });
        let settled = false;
        const exitCode = runCli(["daemon", "start", "--json"], output.environmentWith()).then(
          (code) => {
            settled = true;
            return code;
          },
        );
        // why: `settle` waits one timer tick, about 15 ms on Windows, so the clock moves in whole seconds to keep the 20 s deadline within a few hundred ticks.
        for (let tick = 0; tick < 25 && !settled; tick += 1) {
          clock.advance(1_000);
          await settle();
          await settle();
        }
        // why: the clock is past the deadline now; what is left is the command's real read of
        // daemon.log, which on a busy machine outlasts the two ticks each step gave it (#2141).
        await vi.waitFor(
          () =>
            expect(settled, `${testCase.label}: not settled at ${String(clock.now())}ms`).toBe(
              true,
            ),
          { timeout: 10_000 },
        );
        expect(await exitCode, testCase.label).toBe(1);
        const error = (
          JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "") as {
            error: { code: string; message: string };
          }
        ).error;
        expect(error.code, testCase.label).toBe("DAEMON_STARTUP_FAILED");
        expect(error.message, testCase.label).toContain("Timed out starting simlock daemon");
        expect(error.message, testCase.label).not.toContain("older line");
        if (testCase.expected === undefined) {
          expect(error.message, testCase.label).not.toContain("\n");
        } else {
          expect(error.message, testCase.label).toContain(testCase.expected);
        }
        if (testCase.notExpected !== undefined) {
          expect(error.message, testCase.label).not.toContain(testCase.notExpected);
        }
      } finally {
        await rm(directory, { force: true, recursive: true });
      }
    }
  });
});

describe("CLI: a service manager call fails, or the platform has none (#830)", () => {
  const home = "/Users/me";
  const root = join(home, ".simlock");
  const name = "com.callstack.simlock.worker";
  const plist = join(home, "Library", "LaunchAgents", `${name}.plist`);
  const nodePath = "/opt/node/bin/node";
  const mainPath = "/opt/simlock/dist/daemon/main.js";
  const done = (code: number | null, stderr = "") => ({ code, stdout: "", stderr });

  async function run(options: {
    readonly argv: readonly string[];
    readonly platform?: NodeJS.Platform;
    readonly script?: ConstructorParameters<typeof ScriptedProcessRunner>[0];
    readonly present?: readonly string[];
  }): Promise<{
    readonly exitCode: number;
    readonly stderr: string;
    readonly filesystem: MemoryFilesystem;
  }> {
    const filesystem = new MemoryFilesystem();
    for (const path of options.present ?? []) {
      await filesystem.mkdirp(dirname(path));
      await filesystem.writeFileAtomic(path, "");
    }
    const manager =
      options.script === undefined
        ? undefined
        : new LaunchdServiceManager({
            runner: new ScriptedProcessRunner(options.script),
            filesystem,
            uid: 501,
            clock: new FakeClock(0),
          });
    const ipc = new MemoryIpcTransport();
    const ports: CliEnvironmentPorts = {
      filesystem,
      clock: new FakeClock(0),
      systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
      ipc,
      launcher: launcherFor({
        role: "worker",
        root,
        dataDirectory: root,
        mainPath,
        nodePath,
        home,
        env: {},
        serviceManager: manager,
        notify: () => undefined,
        spawner: new FakeDaemonLauncher(() => undefined, { exit: { code: 1, signal: null } }),
      }),
      daemonHome: { role: "worker", dataDirectory: root, gatewayPresent: false },
      homeDirectory: "/home/operator",
      workingDirectory: "/work/project",
      hostPlatform: "linux",
      runTool: async () => ({ outcome: "not-found" }),
      service: {
        manager,
        platform: options.platform ?? "darwin",
        user: () => "me",
        home,
        root,
        nodePath,
        mainPath,
      },
    };
    const output = outputCapture(ports);
    const exitCode = await runCli(options.argv, output.environmentWith());
    return { exitCode, stderr: output.stderr, filesystem };
  }

  const errorOf = (stderr: string): { code: string; message: string } =>
    (
      JSON.parse(stderr.trim().split("\n").at(-1) ?? "") as {
        error: { code: string; message: string };
      }
    ).error;

  it("a failed or stuck launchctl call is SERVICE_FAILED, a failed load brings back the service that was there and leaves no new plist, and a platform without a service manager is a usage error", async () => {
    for (const command of ["install", "uninstall"]) {
      const result = await run({ argv: ["daemon", command], platform: "freebsd" });
      expect(result.exitCode, `freebsd ${command}`).toBe(2);
      expect(errorOf(result.stderr), `freebsd ${command}`).toEqual({
        code: "USAGE",
        message: `daemon ${command} is supported on macOS, Linux and Windows only`,
      });
    }

    const bootout = {
      match: { command: "launchctl", args: ["bootout", `gui/501/${name}`] },
      result: done(113),
    };
    const gone = {
      match: { command: "launchctl", args: ["print", `gui/501/${name}`] },
      result: done(113),
    };
    const noBoot = {
      match: { command: "launchctl", args: ["print", `system/${name}.u501`] },
      result: done(113),
    };
    const screen = { match: { command: "launchctl", args: ["print", "gui/501"] }, result: done(0) };
    const bootstrap = { command: "launchctl", args: ["bootstrap", "gui/501", plist] };
    const failedLoad = await run({
      argv: ["daemon", "install"],
      present: [plist],
      script: [
        screen,
        { ...gone, result: done(0) },
        noBoot,
        bootout,
        gone,
        {
          match: bootstrap,
          result: done(5, "Bootstrap failed: 5: Input/output error\nsecond line"),
        },
        gone,
        noBoot,
        { match: bootstrap, result: done(0) },
      ],
    });
    expect(failedLoad.exitCode).toBe(1);
    expect(errorOf(failedLoad.stderr)).toEqual({
      code: "SERVICE_FAILED",
      message: `launchctl bootstrap gui/501 ${plist} failed: Bootstrap failed: 5: Input/output error`,
    });
    expect(await failedLoad.filesystem.exists(plist), "the service that was there").toBe(true);

    const stuckLoad = await run({
      argv: ["daemon", "install"],
      script: [
        screen,
        gone,
        noBoot,
        bootout,
        gone,
        { match: bootstrap, result: done(null) },
        { ...gone, result: done(0) },
        noBoot,
        bootout,
        gone,
      ],
    });
    expect(stuckLoad.exitCode).toBe(1);
    expect(errorOf(stuckLoad.stderr)).toEqual({
      code: "SERVICE_FAILED",
      message: `launchctl bootstrap gui/501 ${plist} did not finish within 10 s`,
    });
    expect(await stuckLoad.filesystem.exists(plist)).toBe(false);

    const failedKickstart = await run({
      argv: ["daemon", "start"],
      present: [plist, nodePath, mainPath],
      script: [
        {
          match: { command: "plutil", args: ["-convert", "json", "-o", "-", plist] },
          result: {
            code: 0,
            stdout: JSON.stringify({ ProgramArguments: [nodePath, mainPath] }),
            stderr: "",
          },
        },
        { match: { command: "launchctl", args: ["print", `gui/501/${name}`] }, result: done(0) },
        { match: { command: "launchctl", args: ["print", `gui/501/${name}`] }, result: done(0) },
        {
          match: { command: "launchctl", args: ["kickstart", `gui/501/${name}`] },
          result: done(1, "Could not find service"),
        },
      ],
    });
    expect(failedKickstart.exitCode).toBe(1);
    expect(errorOf(failedKickstart.stderr)).toEqual({
      code: "SERVICE_FAILED",
      message: `launchctl kickstart gui/501/${name} failed: Could not find service`,
    });
  });
});

describe("CLI: daemon service on Windows (#1698)", () => {
  // why: `serviceDefinition` compares the root with `join(home, ".simlock")`, which uses `\` on Windows, so a literal POSIX root would give the task name a hash suffix there.
  const root = join("/Users/me", ".simlock");
  const nodePath = "/opt/node/node.exe";
  const mainPath = "/opt/simlock/dist/daemon/main.js";
  const sid = "S-1-5-21-1-2-3-1001";
  const done = { code: 0, stdout: "", stderr: "" };

  /** why: every change first notes the task that is there, so that a failure can put it back. */
  const queried = (name: string, result: typeof done) => ({
    match: {
      command: "cmd.exe",
      args: ["/d", "/c", `chcp 65001 >nul && schtasks /query /tn ${name} /xml`],
    },
    result,
  });

  async function runWindowsCli(options: {
    readonly argv: readonly string[];
    readonly role: "worker" | "gateway";
    readonly runner: ScriptedProcessRunner;
    readonly filesystem: MemoryFilesystem;
    readonly startAfterInstall?: boolean;
    readonly daemonRunning?: boolean;
    readonly state?: ServiceState;
    readonly files?: readonly string[];
  }): Promise<{ readonly exitCode: number; readonly output: ReturnType<typeof outputCapture> }> {
    const { role, runner, filesystem } = options;
    const dataDirectory = role === "gateway" ? join(root, "gateway") : root;
    const ipcTransport = new MemoryIpcTransport();
    for (const file of options.files ?? []) {
      await filesystem.mkdirp(dirname(file));
      await filesystem.writeFileAtomic(file, "");
    }
    const startDaemon = async (): Promise<void> => {
      // why: the CLI under test derives the endpoint for `hostPlatform: "linux"`, so a Windows host that joins with `\` would listen where the CLI never looks.
      await startInMemoryDaemon({
        adminTokenPath: join(dataDirectory, "admin.token"),
        filesystem,
        ipcTransport,
        socketPath: resolveDaemonSocketPath(dataDirectory, "linux"),
      });
    };
    if (options.daemonRunning === true) await startDaemon();
    const tasks = new TaskSchedulerServiceManager({
      runner,
      filesystem,
      systemRoot: "C:\\Windows",
    });
    const { state } = options;
    const serviceManager: ServiceManager = {
      manager: "task-scheduler",
      state: (definition) =>
        state === undefined ? tasks.state(definition) : Promise.resolve(state),
      uninstall: (definition) => tasks.uninstall(definition),
      start: (definition) => tasks.start(definition),
      isAtBoot: async () => false,
      nodeVersion: async () => undefined,
      saved: (definition) => tasks.saved(definition),
      backup: (definition) => tasks.backup(definition),
      startChoices: () => tasks.startChoices(),
      prepare: () => tasks.prepare(),
      stage: () => tasks.stage(),
      install: async (definition) => {
        const installed = await tasks.install(definition);
        if (options.startAfterInstall === true) await startDaemon();
        return installed;
      },
    };
    const output = outputCapture(
      {
        filesystem,
        clock: new FakeClock(0),
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
        ipc: ipcTransport,
        launcher: new FakeDaemonLauncher(),
        daemonHome: { role, dataDirectory, gatewayPresent: false },
        homeDirectory: "/Users/me",
        workingDirectory: "C:\\work",
        hostPlatform: "linux",
        runTool: async () => ({ outcome: "not-found" }),
        service: {
          manager: serviceManager,
          platform: "win32",
          home: "/Users/me",
          user: () => "me",
          root,
          nodePath,
          mainPath,
        },
      },
      { PATH: "C:\\bin" },
    );
    const exitCode = await runCli(options.argv, output.environmentWith());
    return { exitCode, output };
  }

  async function installOnWindows(options: {
    readonly argv: readonly string[];
    readonly role?: "worker" | "gateway";
    readonly whoami?: ProcessResult;
    readonly create?: ProcessResult;
  }): Promise<{
    readonly exitCode: number;
    readonly output: ReturnType<typeof outputCapture>;
    readonly runner: ScriptedProcessRunner;
    readonly filesystem: MemoryFilesystem;
    readonly name: string;
    readonly xmlPath: string;
    readonly written: { readonly text: string; readonly encoding: string } | undefined;
  }> {
    const role = options.role ?? "worker";
    const dataDirectory = role === "gateway" ? join(root, "gateway") : root;
    const name = `com.callstack.simlock.${role}`;
    const xmlPath = join(dataDirectory, "service-task.xml");
    const filesystem = new MemoryFilesystem();
    let written: { readonly text: string; readonly encoding: string } | undefined;
    const asked = queried(name, { ...done, code: 1 });
    const fails = options.whoami !== undefined || options.create !== undefined;
    const runner = new ScriptedProcessRunner([
      asked,
      {
        match: { command: "whoami", args: ["/user", "/fo", "csv", "/nh"] },
        result: options.whoami ?? { ...done, stdout: `"desktop\\me","${sid}"\r\n` },
      },
      ...(options.whoami === undefined
        ? [
            {
              match: { command: "schtasks", args: ["/end", "/tn", name] },
              result: { code: 1, stdout: "", stderr: "ERROR: There are no running instances." },
            },
            {
              match: {
                command: "schtasks",
                args: ["/create", "/tn", name, "/xml", xmlPath, "/f"],
              },
              result: options.create ?? done,
              onSpawn: () => {
                const encoding = filesystem.encodingOf(xmlPath);
                void filesystem.readFile(xmlPath).then((text) => {
                  written = { text, encoding };
                });
              },
            },
          ]
        : []),
      ...(fails ? [asked] : []),
    ]);
    const { exitCode, output } = await runWindowsCli({
      argv: options.argv,
      role,
      runner,
      filesystem,
      startAfterInstall: true,
    });
    return { exitCode, output, runner, filesystem, name, xmlPath, written };
  }

  function supervisorArguments(xml: string): RegExpExecArray | null {
    const args = /<Arguments>(.*)<\/Arguments>/.exec(xml)?.[1] ?? "";
    return /^--headless "([^"]*)" "([^"]*)"( --gateway)? --task (\S+) --install-id ([0-9a-f-]{36}) --environment (\S+)$/.exec(
      args,
    );
  }

  async function expectGatewayAndJsonInstalls(): Promise<void> {
    const gateway = await installOnWindows({
      argv: ["--gateway", "daemon", "install"],
      role: "gateway",
    });
    expect(gateway.output.stderr).toBe("");
    expect(gateway.output.stdout.split("\n")[0]).toBe(
      "Service installed: com.callstack.simlock.gateway (task-scheduler)",
    );
    const gatewayParts = supervisorArguments(gateway.written?.text ?? "");
    expect(gatewayParts?.[3], "the supervisor gets --gateway").toBe(" --gateway");
    expect(gatewayParts?.[4]).toBe("com.callstack.simlock.gateway");

    const json = await installOnWindows({ argv: ["daemon", "install", "--json"] });
    expect(JSON.parse(json.output.stdout)).toEqual({
      status: "installed",
      service: {
        state: "installed",
        manager: "task-scheduler",
        name: "com.callstack.simlock.worker",
        path: "\\com.callstack.simlock.worker",
      },
    });
  }

  it("an operator runs daemon install on Windows: the user's SID goes into a UTF-16 logon task that runs the supervisor hidden with the saved variables, the daemon answers, and install prints the name, Daemon running and the login hint; --gateway names the gateway task and passes --gateway to the supervisor, and --json answers the task-scheduler manager", async () => {
    const { exitCode, output, runner, filesystem, name, xmlPath, written } = await installOnWindows(
      { argv: ["daemon", "install"] },
    );

    expect(output.stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(runner.calls.map((call) => [call.command, call.args[0]])).toEqual([
      ["cmd.exe", "/d"],
      ["whoami", "/user"],
      ["schtasks", "/end"],
      ["schtasks", "/create"],
    ]);
    expect(output.stdout.split("\n").slice(0, 2)).toEqual([
      `Service installed: ${name} (task-scheduler)`,
      "Daemon running",
    ]);
    expect(output.stdout.trimEnd().split("\n").at(-1)).toBe(
      "To start after a reboot, turn on automatic login for this user.",
    );
    expect(written?.encoding).toBe("utf16le");
    const xml = written?.text ?? "";
    expect(xml.startsWith('\uFEFF<?xml version="1.0" encoding="UTF-16"?>')).toBe(true);
    for (const element of [
      `<LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger>`,
      `<UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>`,
      "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "<Priority>5</Priority>",
      "<Enabled>true</Enabled>",
      "<Description>simlock worker daemon</Description>",
      "<Command>C:\\Windows\\System32\\conhost.exe</Command>",
    ]) {
      expect(xml, element).toContain(element);
    }
    const parts = supervisorArguments(xml);
    expect(parts?.slice(1, 5)).toEqual([
      nodePath,
      join(dirname(mainPath), "service-main.js"),
      undefined,
      name,
    ]);
    expect(JSON.parse(Buffer.from(parts?.[6] ?? "", "base64url").toString("utf8"))).toEqual({
      SIMLOCK_HOME: root,
      PATH: "C:\\bin",
    });
    expect(await filesystem.exists(xmlPath), "the XML file is deleted after create").toBe(false);
    await expectGatewayAndJsonInstalls();
  });

  it("an install whose registration fails is SERVICE_FAILED with the command's first stderr line, and leaves no task XML", async () => {
    const name = "com.callstack.simlock.worker";
    const xmlPath = join(root, "service-task.xml");
    const cases = [
      {
        label: "schtasks /create exits 1",
        create: { code: 1, stdout: "", stderr: "ERROR: Access is denied.\nsecond line" },
        message: `schtasks /create /tn ${name} /xml ${xmlPath} /f failed: ERROR: Access is denied.`,
      },
      {
        label: "whoami exits 1",
        whoami: { code: 1, stdout: "", stderr: "ERROR: no user" },
        message: "whoami /user /fo csv /nh failed: ERROR: no user",
      },
      {
        label: "whoami prints no SID",
        whoami: { code: 0, stdout: '"desktop\\me"\r\n', stderr: "" },
        message: "whoami /user printed no SID",
      },
      {
        label: "a call past 10 s",
        create: { code: null, stdout: "", stderr: "" },
        message: `schtasks /create /tn ${name} /xml ${xmlPath} /f did not finish within 10 s`,
      },
    ];
    for (const { label, message, ...results } of cases) {
      const failed = await installOnWindows({ argv: ["daemon", "install"], ...results });
      expect(failed.exitCode, label).toBe(1);
      expect(JSON.parse(failed.output.stderr.trim()), label).toEqual({
        error: { code: "SERVICE_FAILED", message },
      });
      expect(await failed.filesystem.exists(xmlPath), label).toBe(false);
      expect(
        failed.runner.calls.every((call) => call.options.timeoutMs === 10_000),
        label,
      ).toBe(true);
    }
  });

  it("an operator runs daemon uninstall on Windows: the daemon is stopped, the task is deleted, and no task or a failed delete is reported", async () => {
    const name = "com.callstack.simlock.worker";
    const taskState: ServiceState = { state: "installed", path: `\\${name}` };
    const deleteArgs = ["/delete", "/tn", name, "/f"];
    const cases = [
      {
        label: "task installed and daemon running",
        argv: ["daemon", "uninstall"],
        state: taskState,
        daemonRunning: true,
        script: [
          queried(name, done),
          { match: { command: "schtasks", args: deleteArgs }, result: done },
        ],
        stdout: `Daemon stopping\nService removed: ${name} (task-scheduler)\n`,
      },
      {
        label: "task installed, no daemon",
        argv: ["daemon", "uninstall"],
        state: taskState,
        script: [
          queried(name, done),
          { match: { command: "schtasks", args: deleteArgs }, result: done },
        ],
        stdout: `Service removed: ${name} (task-scheduler)\n`,
      },
      {
        label: "no task: schtasks /delete is not run",
        argv: ["daemon", "uninstall"],
        state: { state: "not-installed" } as ServiceState,
        script: [],
        stdout: `Service not installed: ${name}\n`,
      },
    ];
    for (const { label, script, stdout, ...rest } of cases) {
      const runner = new ScriptedProcessRunner(script);
      const { exitCode, output } = await runWindowsCli({
        ...rest,
        role: "worker",
        runner,
        filesystem: new MemoryFilesystem(),
      });
      expect(output.stderr, label).toBe("");
      expect(exitCode, label).toBe(0);
      expect(output.stdout, label).toBe(stdout);
      expect(runner.calls.length, label).toBe(script.length);
    }

    const failed = await runWindowsCli({
      argv: ["daemon", "uninstall"],
      role: "worker",
      runner: new ScriptedProcessRunner([
        queried(name, done),
        {
          match: { command: "schtasks", args: deleteArgs },
          result: { code: 1, stdout: "", stderr: "ERROR: The system cannot find the file." },
        },
        queried(name, done),
      ]),
      filesystem: new MemoryFilesystem(),
      state: taskState,
    });
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.output.stderr.trim())).toEqual({
      error: {
        code: "SERVICE_FAILED",
        message: `schtasks /delete /tn ${name} /f failed: ERROR: The system cannot find the file.`,
      },
    });
  });

  it("daemon status on Windows prints one Service: line from the task and the user's desktop session, and --json carries the same state", async () => {
    const name = "com.callstack.simlock.worker";
    const supervisor = "/opt/simlock/dist/daemon/service-main.js";
    const query = {
      command: "cmd.exe",
      args: ["/d", "/c", `chcp 65001 >nul && schtasks /query /tn ${name} /xml`],
    };
    const whoami = {
      command: "cmd.exe",
      args: ["/d", "/c", "chcp 65001 >nul && whoami /user /fo csv /nh"],
    };
    const tasklist = {
      command: "tasklist",
      args: ["/fi", "USERNAME eq desktop\\me", "/fi", "SESSION ne 0", "/fo", "csv", "/nh"],
    };
    const taskXml = (options: {
      readonly node?: string;
      readonly supervisor?: string;
      readonly arguments?: string;
      readonly enabled?: boolean;
    }): string => {
      const args =
        options.arguments ??
        `--headless "${options.node ?? nodePath}" "${options.supervisor ?? supervisor}" --task ${name} --install-id 1 --environment e30`;
      return `<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Settings><Enabled>${String(options.enabled ?? true)}</Enabled></Settings><Actions><Exec><Command>C:\\Windows\\System32\\conhost.exe</Command><Arguments>${args}</Arguments></Exec></Actions></Task>`;
    };
    const ok = (stdout: string): ProcessResult => ({ code: 0, stdout, stderr: "" });
    const session = [{ match: whoami, result: ok('"desktop\\me","S-1-5-21-1"\r\n') }];
    const present = [nodePath, supervisor];
    const info = "INFO: No tasks are running which match the specified criteria.\r\n";
    const cases = [
      {
        label: "no task",
        files: [],
        script: [{ match: query, result: { code: 1, stdout: "", stderr: "ERROR" } }],
        line: "Service: not installed",
      },
      {
        label: "task, user at the screen",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          ...session,
          { match: tasklist, result: ok('"sihost.exe","4242","Console","1","20,000 K"\r\n') },
        ],
        line: `Service: installed (task-scheduler, ${name})`,
      },
      {
        label: "no desktop session: tasklist prints only its INFO line",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          ...session,
          { match: tasklist, result: ok(info) },
        ],
        line: `Service: not loaded (task-scheduler, ${name}): commands start the daemon without it`,
      },
      {
        label: "tasklist fails",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          ...session,
          { match: tasklist, result: { code: 1, stdout: "", stderr: "ERROR" } },
        ],
        line: `Service: not loaded (task-scheduler, ${name}): commands start the daemon without it`,
      },
      {
        label: "tasklist takes more than 10 s",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          ...session,
          { match: tasklist, result: { code: null, stdout: "", stderr: "" } },
        ],
        line: `Service: not loaded (task-scheduler, ${name}): commands start the daemon without it`,
      },
      {
        label: "task disabled by hand",
        files: present,
        script: [{ match: query, result: ok(taskXml({ enabled: false })) }],
        line: `Service: not loaded (task-scheduler, ${name}): commands start the daemon without it`,
      },
      {
        label: "Node path gone",
        files: [supervisor],
        script: [{ match: query, result: ok(taskXml({})) }],
        line: `Service: broken (task-scheduler, ${name}): ${nodePath} is gone; run simlock daemon install`,
      },
      {
        label: "supervisor path gone",
        files: [nodePath],
        script: [{ match: query, result: ok(taskXml({})) }],
        line: `Service: broken (task-scheduler, ${name}): ${supervisor} is gone; run simlock daemon install`,
      },
      {
        label: "arguments without two quoted paths after --headless",
        files: present,
        script: [{ match: query, result: ok(taskXml({ arguments: "--headless node" })) }],
        line: `Service: broken (task-scheduler, ${name}): \\${name} is gone; run simlock daemon install`,
      },
      {
        label: "whoami prints no account name",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          { match: whoami, result: ok("\r\n") },
        ],
        line: `Service: not loaded (task-scheduler, ${name}): commands start the daemon without it`,
      },
      {
        label: "a non-ASCII account name is read as UTF-8 and filtered by whole",
        files: present,
        script: [
          { match: query, result: ok(taskXml({})) },
          { match: whoami, result: ok('"desktop\\józef","S-1-5-21-1"\r\n') },
          {
            match: {
              command: "tasklist",
              args: [
                "/fi",
                "USERNAME eq desktop\\józef",
                "/fi",
                "SESSION ne 0",
                "/fo",
                "csv",
                "/nh",
              ],
            },
            result: ok('"sihost.exe","4242","Console","1","20,000 K"\r\n'),
          },
        ],
        line: `Service: installed (task-scheduler, ${name})`,
      },
      {
        label: "a path with an ampersand is read as the task XML escapes it",
        files: [nodePath, supervisor, "/opt/R&D/node.exe"],
        script: [
          { match: query, result: ok(taskXml({ node: "/opt/R&amp;D/node.exe" })) },
          ...session,
          { match: tasklist, result: ok('"sihost.exe","4242","Console","1","20,000 K"\r\n') },
        ],
        line: `Service: installed (task-scheduler, ${name})`,
      },
      {
        label: "a path with a non-ASCII character is read whole",
        files: [nodePath, "/opt/simlock-ü/dist/daemon/service-main.js"],
        script: [
          {
            match: query,
            result: ok(taskXml({ supervisor: "/opt/simlock-ü/dist/daemon/service-main.js" })),
          },
          ...session,
          { match: tasklist, result: ok('"sihost.exe","4242","Console","1","20,000 K"\r\n') },
        ],
        line: `Service: installed (task-scheduler, ${name})`,
      },
    ];
    for (const { label, files, script, line } of cases) {
      const runner = new ScriptedProcessRunner(script);
      const { exitCode, output } = await runWindowsCli({
        argv: ["daemon", "status"],
        role: "worker",
        runner,
        filesystem: new MemoryFilesystem(),
        files,
      });
      expect(output.stderr, label).toBe("");
      expect(exitCode, label).toBe(0);
      expect(output.stdout, label).toBe(`Daemon stopped\n${line}\n`);
      expect(runner.calls.length, label).toBe(script.length);
      expect(
        runner.calls.every((call) => call.options.timeoutMs === 10_000),
        label,
      ).toBe(true);
    }

    const json = await runWindowsCli({
      argv: ["daemon", "status", "--json"],
      role: "worker",
      runner: new ScriptedProcessRunner([
        { match: query, result: ok(taskXml({ enabled: false })) },
      ]),
      filesystem: new MemoryFilesystem(),
      files: present,
    });
    expect(JSON.parse(json.output.stdout)).toEqual({
      status: "stopped",
      service: { state: "not-loaded", manager: "task-scheduler", name, path: `\\${name}` },
    });
  });
});

describe("CLI: daemon restart (ADR 0099 §6, B14)", () => {
  const run = async (
    argv: readonly string[],
    restartDaemon?: () => Promise<{ restarting: true }>,
  ) => {
    const output = outputCapture();
    let asked = 0;
    const exitCode = await runCli(
      ["daemon", "restart", ...argv],
      output.environmentWith({
        connectExistingAdmin: async () =>
          fakeClient({
            restartDaemon: async () => {
              asked += 1;
              return restartDaemon === undefined ? { restarting: true } : restartDaemon();
            },
          }),
      }),
    );
    // why: a command with no admin token also prints the agent-session notice on stderr, so only an error line counts as a failure.
    return {
      asked,
      exitCode,
      failed: output.stderr.includes('"error"'),
      stderr: output.stderr,
      stdout: output.stdout,
    };
  };

  /** why: a restart as the command sees it, in ms after the request: when the old daemon ends, when a new one runs, and what the helper's record says. */
  interface Timeline {
    readonly oldEnds: number;
    readonly newRuns: number;
    readonly record: (now: number) => RestartRecord | undefined;
    readonly interruptAt?: number;
    /** why: until it is asked to stop, the old daemon answers as before. */
    readonly stops?: number;
    /** why: another command's restart is already past its stop, so there is no daemon to ask. */
    readonly underWay?: boolean;
  }
  const restartOver = async (
    { oldEnds, newRuns, record, interruptAt = Infinity, stops = 0, underWay = false }: Timeline,
    argv: readonly string[] = [],
  ) => {
    const output = outputCapture();
    const clock = new FakeClock(0);
    const signals = new EventEmitter();
    let asked = underWay;
    const exitCode = await runCli(
      ["daemon", "restart", ...argv],
      output.environmentWith({
        clock,
        signals: signals as unknown as CliEnvironment["signals"],
        sleep: async (milliseconds) => {
          clock.advance(milliseconds);
        },
        connectExistingAdmin: async () => {
          if (asked && (clock.now() < oldEnds || clock.now() < newRuns)) {
            throw clock.now() < oldEnds
              ? new SimlockError("DAEMON_STOPPING", "protocol", "Daemon is stopping", {})
              : new IpcError("endpoint-not-found", "no daemon", undefined);
          }
          return fakeClient({
            restartDaemon: async () => {
              asked = true;
              return { restarting: true };
            },
            updateDaemon: (async () => {
              if (clock.now() < stops) return { update: null };
              throw clock.now() < oldEnds
                ? new SimlockError("DAEMON_STOPPING", "protocol", "Daemon is stopping", {})
                : new SimlockError("DAEMON_CONNECTION_LOST", "transport", "closed", {});
            }) as never,
          });
        },
        service: {
          restart: async () => {
            if (clock.now() >= interruptAt) signals.emit("SIGINT");
            return record(clock.now());
          },
        } as never,
      }),
    );
    // why: a look under way at Ctrl-C ends after the command.
    await settle();
    const errorLine = output.stderr.split("\n").find((line) => line.includes('"error"'));
    return {
      exitCode,
      endedAt: clock.now(),
      stdout: output.stdout,
      error: errorLine === undefined ? undefined : JSON.parse(errorLine).error,
    };
  };
  const helperUntil = (end: number, after?: RestartRecord) => (now: number) =>
    now < end ? { pid: 7, live: true } : after;

  it("daemon restart ends once a new daemon runs and the helper has ended, also when another command's daemon came first, an earlier restart is still recorded or still ending, or the helper leaves no record", async () => {
    const earlier = { pid: 6, live: false, failed: "port taken" };
    const earlierThen = (ended: RestartRecord | undefined) => (now: number) =>
      now < 200 ? { pid: 6, live: true } : now < 400 ? ended : helperUntil(1_200)(now);
    const rows = [
      { name: "plain", oldEnds: 300, newRuns: 900, record: helperUntil(1_200), endsAt: 1_200 },
      {
        name: "another command's daemon",
        oldEnds: 300,
        newRuns: 300,
        record: helperUntil(1_200),
        endsAt: 1_200,
      },
      {
        name: "an earlier failure",
        oldEnds: 300,
        newRuns: 900,
        record: (now: number) => (now < 200 ? earlier : helperUntil(1_200)(now)),
        endsAt: 1_200,
      },
      ...[undefined, earlier, { pid: 6, live: false }].map((ended) => ({
        name: `an earlier restart that ends with ${JSON.stringify(ended)}`,
        stops: 500,
        oldEnds: 600,
        newRuns: 900,
        record: earlierThen(ended),
        endsAt: 1_200,
      })),
      { name: "no record", oldEnds: 300, newRuns: 900, record: () => undefined, endsAt: 900 },
    ];
    for (const { name, endsAt, ...timeline } of rows) {
      expect(await restartOver(timeline), name).toEqual({
        exitCode: 0,
        endedAt: endsAt,
        stdout: "Daemon restarting\nDaemon running\n",
        error: undefined,
      });
      expect(await restartOver(timeline, ["--json"]), name).toMatchObject({
        exitCode: 0,
        stdout: '{"status":"running"}\n',
      });
    }
  });

  it("daemon restart fails with the helper's reason, or points to the log when the helper crashed, started nothing or never ran", async () => {
    const see = "See simlock daemon logs";
    const failedWith = (failed: string) => ({ pid: 7, live: false, failed });
    const rows = [
      {
        name: "reason",
        oldEnds: 300,
        record: helperUntil(1_200, failedWith("daemon start: port 4701 is taken")),
        message: "The daemon did not restart: daemon start: port 4701 is taken.",
      },
      {
        name: "crashed",
        oldEnds: 300,
        record: helperUntil(1_200, { pid: 7, live: false }),
        message: `The restart ended and no new daemon runs. ${see}`,
      },
      {
        name: "stopped again",
        oldEnds: 300,
        record: helperUntil(1_200),
        message: `The daemon restarted and has stopped since. ${see}`,
      },
      {
        name: "no record and no daemon",
        oldEnds: 300,
        record: () => undefined,
        message: `The daemon did not restart in time. ${see}`,
      },
      {
        name: "a helper that never ends",
        oldEnds: Infinity,
        record: helperUntil(Infinity),
        message: `The daemon did not restart in time. ${see}`,
      },
    ];
    for (const { name, message, ...timeline } of rows) {
      expect(await restartOver({ ...timeline, newRuns: Infinity }, ["--json"]), name).toMatchObject(
        {
          exitCode: 1,
          stdout: "",
          error: { code: "DAEMON_STARTUP_FAILED", message },
        },
      );
    }
  });

  it("daemon restart that finds no daemon, or one that is stopping, during another restart waits for that restart and ends as it does", async () => {
    const waiting = "A restart is running; waiting for it to end.\n";
    for (const oldEnds of [0, 300]) {
      const during = { oldEnds, newRuns: 900, record: helperUntil(1_200), underWay: true };
      expect(await restartOver(during), `${oldEnds}`).toMatchObject({
        exitCode: 0,
        endedAt: 1_200,
        stdout: `${waiting}Daemon running\n`,
      });
      const failed = { pid: 7, live: false, failed: "port taken" };
      expect(
        await restartOver({ ...during, newRuns: Infinity, record: helperUntil(1_200, failed) }),
        `${oldEnds}`,
      ).toMatchObject({
        exitCode: 1,
        error: { message: "The daemon did not restart: port taken." },
      });
    }
  });

  it("daemon restart says what a long restart waits for, and Ctrl-C ends the command with exit 1 and says the restart goes on", async () => {
    const long = { oldEnds: 60_000, newRuns: 90_000, record: helperUntil(90_000) };
    const waiting =
      "Daemon restarting\nWaiting for the old daemon to finish its work and stop. Ctrl-C stops waiting; the restart goes on.\n";
    expect(await restartOver(long)).toMatchObject({
      exitCode: 0,
      stdout: `${waiting}Waiting for the new daemon to start.\nDaemon running\n`,
    });
    expect(await restartOver({ ...long, interruptAt: 30_000 })).toMatchObject({
      exitCode: 1,
      endedAt: 30_000,
      stdout: `${waiting}Stopped waiting. The restart goes on; run simlock daemon status to see it.\n`,
    });
    expect(await restartOver({ ...long, interruptAt: 5_000 })).toMatchObject({
      stdout:
        "Daemon restarting\nStopped waiting. The restart goes on; run simlock daemon status to see it.\n",
    });
    expect(await restartOver({ ...long, interruptAt: 30_000 }, ["--json"])).toMatchObject({
      exitCode: 1,
      stdout: '{"status":"restarting"}\n',
    });
  });

  it("with no daemon running prints Daemon not running, or {status: not-running} with --json, and exits 0", async () => {
    const absent = async (argv: readonly string[]) => {
      const output = outputCapture();
      let launched = false;
      const exitCode = await runCli(
        ["daemon", "restart", ...argv],
        output.environmentWith({
          connectAdmin: async () => {
            launched = true;
            return fakeClient();
          },
          connectExistingAdmin: async () => {
            throw new IpcError("endpoint-not-found", "no daemon", undefined);
          },
        }),
      );
      return { exitCode, launched, stdout: output.stdout };
    };

    expect({ text: await absent([]), json: await absent(["--json"]) }).toEqual({
      text: { exitCode: 0, launched: false, stdout: "Daemon not running\n" },
      json: { exitCode: 0, launched: false, stdout: '{"status":"not-running"}\n' },
    });
  });

  it("prints a refusal and exits by its code, and ends 30 s after the connect began when the daemon never answers, closing the connection", async () => {
    const refusals = [];
    for (const code of ["DAEMON_UPDATING", "BAD_REQUEST"] as const) {
      const refused = await run([], async () => {
        throw new SimlockError(code, "protocol", "refused", {});
      });
      refusals.push({
        code,
        exitCode: refused.exitCode,
        error: JSON.parse(refused.stderr.trim().split("\n").at(-1) ?? "").error,
      });
    }
    expect(refusals).toEqual([
      {
        code: "DAEMON_UPDATING",
        exitCode: 1,
        error: { code: "DAEMON_UPDATING", message: "refused" },
      },
      { code: "BAD_REQUEST", exitCode: 2, error: { code: "BAD_REQUEST", message: "refused" } },
    ]);

    const message = "The daemon did not answer in 30 s. It may still restart.";
    const stalled = async (stall: "connecting" | "calling") => {
      const output = outputCapture();
      const clock = new FakeClock(0);
      let closed = false;
      const running = runCli(
        ["daemon", "restart"],
        output.environmentWith({
          clock,
          connectExistingAdmin: async () =>
            stall === "connecting"
              ? new Promise(() => {})
              : fakeClient({
                  close: async () => {
                    closed = true;
                  },
                  restartDaemon: () => new Promise(() => {}),
                }),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      clock.advance(29_999);
      const before = await Promise.race([
        running,
        new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 10)),
      ]);
      clock.advance(1);
      const exitCode = await Promise.race([
        running,
        new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 100)),
      ]);
      return {
        stall,
        before,
        exitCode,
        closed,
        error: JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "{}").error,
      };
    };
    const lost = { code: "DAEMON_CONNECTION_LOST", message };
    expect([await stalled("connecting"), await stalled("calling")]).toEqual([
      { stall: "connecting", before: "still waiting", exitCode: 1, closed: false, error: lost },
      { stall: "calling", before: "still waiting", exitCode: 1, closed: true, error: lost },
    ]);
  });

  it("with --gateway and no gateway on this machine, daemon logs stops with GATEWAY_NOT_PRESENT", async () => {
    const output = outputCapture();
    let connected = false;
    const exitCode = await runCli(
      ["--gateway", "daemon", "logs"],
      output.environmentWith({
        connectExistingAdmin: async () => {
          connected = true;
          return fakeClient();
        },
      }),
    );
    expect({ exitCode, connected, code: JSON.parse(output.stderr).error.code }).toEqual({
      exitCode: 2,
      connected: false,
      code: "GATEWAY_NOT_PRESENT",
    });
  });
});

describe("CLI: --gateway daemon stop, restart and status with no gateway present (#2528)", () => {
  const home = "/Users/me";
  const root = join(home, ".simlock");

  async function lifecycle(role: "worker" | "gateway", argv: readonly string[]) {
    const dataDirectory = role === "gateway" ? join(root, "gateway") : root;
    const filesystem = new MemoryFilesystem();
    const launcher = new FakeDaemonLauncher(undefined, { exit: { code: 1, signal: null } });
    const serviceManager = new FakeServiceManager();
    const output = outputCapture({
      filesystem,
      clock: new FakeClock(0),
      systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
      ipc: new MemoryIpcTransport(),
      launcher,
      daemonHome: { role, dataDirectory, gatewayPresent: false },
      homeDirectory: "/home/operator",
      workingDirectory: "/work/project",
      hostPlatform: process.platform,
      runTool: async () => ({ outcome: "not-found" }),
      service: {
        manager: serviceManager,
        platform: "darwin",
        home,
        user: () => "me",
        root,
        nodePath: "/opt/node/bin/node",
        mainPath: "/opt/simlock/dist/daemon/main.js",
      },
    });
    const exitCode = await runCli(
      role === "gateway" ? ["--gateway", ...argv] : argv,
      output.environmentWith(),
    );
    return {
      exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      launched: launcher.launches + serviceManager.starts.length,
      gatewayFolder: await filesystem.exists(join(root, "gateway")),
    };
  }

  it("answers not running, in text (the gateway says Gateway, the worker Daemon) and --json, exits 0, starts nothing and makes no gateway folder", async () => {
    const answer = (stdout: string) => ({
      exitCode: 0,
      stdout,
      stderr: "",
      launched: 0,
      gatewayFolder: false,
    });
    const rows = [
      { role: "worker", argv: ["daemon", "stop"], expected: answer("Daemon not running\n") },
      {
        role: "worker",
        argv: ["daemon", "stop", "--json"],
        expected: answer('{"status":"not-running"}\n'),
      },
      { role: "worker", argv: ["daemon", "restart"], expected: answer("Daemon not running\n") },
      {
        role: "worker",
        argv: ["daemon", "restart", "--json"],
        expected: answer('{"status":"not-running"}\n'),
      },
      {
        role: "worker",
        argv: ["daemon", "status"],
        expected: answer("Daemon stopped\nService: not installed\n"),
      },
      {
        role: "worker",
        argv: ["daemon", "status", "--json"],
        expected: answer(
          '{"status":"stopped","service":{"state":"not-installed","manager":"launchd","name":"com.callstack.simlock.worker"}}\n',
        ),
      },
      { role: "gateway", argv: ["daemon", "stop"], expected: answer("Gateway not running\n") },
      {
        role: "gateway",
        argv: ["daemon", "stop", "--json"],
        expected: answer('{"status":"not-running"}\n'),
      },
      { role: "gateway", argv: ["daemon", "restart"], expected: answer("Gateway not running\n") },
      {
        role: "gateway",
        argv: ["daemon", "restart", "--json"],
        expected: answer('{"status":"not-running"}\n'),
      },
      {
        role: "gateway",
        argv: ["daemon", "status"],
        expected: answer("Gateway not running\nService: not installed\n"),
      },
      {
        role: "gateway",
        argv: ["daemon", "status", "--json"],
        expected: answer(
          '{"status":"stopped","service":{"state":"not-installed","manager":"launchd","name":"com.callstack.simlock.gateway"}}\n',
        ),
      },
    ] as const;

    const actual = [];
    for (const { role, argv } of rows) {
      actual.push({ role, argv, outcome: await lifecycle(role, argv) });
    }

    expect(actual).toEqual(
      rows.map(({ role, argv, expected }) => ({ role, argv, outcome: expected })),
    );
  });
});

describe("CLI: a command that asks the running daemon, when the daemon drops the connection (#2579)", () => {
  /** why: the real CLI environment, so the connect, the `hello` and the call go over the real wire; only the socket's far end is staged, and the clock never moves. */
  const dropping = async (argv: readonly string[], dropAt: "hello" | "call") => {
    const ipc = new MemoryIpcTransport();
    const frames: string[] = [];
    await ipc.listen(resolveDaemonSocketPath("/simlock", "linux"), (connection) => {
      connection.onData((chunk) => {
        for (const line of chunk.split("\n").filter((text) => text.trim() !== "")) {
          const frame = JSON.parse(line) as { id: number; type: string };
          frames.push(frame.type);
          if (frame.type !== "hello" || dropAt === "hello") {
            void connection.close();
            return;
          }
          const reply = {
            id: frame.id,
            ok: true,
            payload: {
              protocolVersion: PROTOCOL_VERSION_RANGE.max,
              daemonProtocolRange: PROTOCOL_VERSION_RANGE,
              version: "0.0.0-test",
              role: "admin",
              principal: "test-requester",
            },
          };
          void connection.write(`${JSON.stringify(reply)}\n`);
        }
      });
    });
    const clock = new FakeClock(0);
    const written: unknown[] = [];
    // why: a token in the environment, so no read of the token file waits on the fake clock.
    const output = outputCapture(
      { ...realCliEnvironmentPorts(), clock, ipc },
      { SIMLOCK_ADMIN_TOKEN: "probe" },
    );
    const exitCode = await runCli(
      argv,
      output.environmentWith({
        writeConfigFile: async (contents) => {
          written.push(contents);
        },
      }),
    );
    return {
      frames,
      exitCode,
      stdout: output.stdout,
      error: JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "{}").error,
      written,
    };
  };

  it("daemon restart and config set report a connection the daemon dropped at hello or during the call as closed, not as 30 s without an answer, and keep what may still have happened only when the call was sent", async () => {
    const closed = "Daemon connection closed";
    const restart = ["daemon", "restart"];
    const set = ["config", "set", "log.level", "debug"];
    const rows = [
      { argv: restart, dropAt: "hello" },
      { argv: [...restart, "--json"], dropAt: "hello" },
      { argv: restart, dropAt: "call" },
      { argv: [...restart, "--json"], dropAt: "call" },
      { argv: set, dropAt: "hello" },
      { argv: set, dropAt: "call" },
    ] as const;
    const seen = [];
    for (const { argv, dropAt } of rows) {
      seen.push({ command: argv.join(" "), dropAt, ...(await dropping(argv, dropAt)) });
    }
    const lost = (message: string) => ({ code: "DAEMON_CONNECTION_LOST", message });
    const failed = { exitCode: 1, stdout: "", written: [] };
    expect(seen).toEqual([
      {
        command: "daemon restart",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "daemon restart --json",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "daemon restart",
        dropAt: "call",
        frames: ["hello", "daemon.restart"],
        error: lost("The daemon closed the connection. It may still restart."),
        ...failed,
      },
      {
        command: "daemon restart --json",
        dropAt: "call",
        frames: ["hello", "daemon.restart"],
        error: lost("The daemon closed the connection. It may still restart."),
        ...failed,
      },
      {
        command: "config set log.level debug",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "config set log.level debug",
        dropAt: "call",
        frames: ["hello", "settings.set"],
        error: lost(
          "The daemon closed the connection. The change may still be made: read it with simlock config get log.level, or run the command again.",
        ),
        ...failed,
      },
    ]);
  });
});
