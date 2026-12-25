import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FakeServiceManager,
  serviceDefinition,
  type ServiceManager,
  type ServiceState,
} from "../ports/service/index.js";
import { IpcError, MemoryIpcTransport, type IpcConnector } from "../ports/link/index.js";
import { runCli, type CliEnvironment } from "./index.js";
import { fakeClient, outputCapture, realCliEnvironmentPorts, simlockError } from "./test-index.js";

async function runDaemonStatus(
  testCase: {
    readonly role: "worker" | "gateway";
    readonly running: boolean;
    readonly state: ServiceState | undefined;
  },
  json: boolean,
): Promise<{ readonly stdout: string }> {
  const home = "/Users/me";
  const output = outputCapture();
  const manager =
    testCase.state === undefined ? undefined : new FakeServiceManager({ state: testCase.state });
  const environment = output.environmentWith({
    daemonHome: { role: testCase.role, dataDirectory: "/simlock", gatewayPresent: false },
    connectExistingAdmin: async () => {
      if (!testCase.running)
        throw new IpcError("connection-refused", "connect ECONNREFUSED", undefined);
      return fakeClient();
    },
    service: {
      manager,
      platform: manager === undefined ? "linux" : "darwin",
      user: () => "me",
      checkConfig: async () => {},
      home: "/Users/me",
      windowSettings: async () => [],
      definition: async () =>
        serviceDefinition({
          role: testCase.role,
          root: join(home, ".simlock"),
          dataDirectory: "/simlock",
          home,
          nodePath: "/Users/me/.nvm/versions/node/v22.13.0/bin/node",
          mainPath: "/Users/me/simlock/dist/daemon/main.js",
          env: {},
        }),
    },
  });
  await expect(
    runCli(["daemon", "status", ...(json ? ["--json"] : [])], environment),
  ).resolves.toBe(0);
  return output;
}

// why: 144 bytes, so `<dataDirectory>/daemon.sock` is 156, past macOS's 103, as in the report.
const LONG_DIRECTORY = `/Users/me/${"x".repeat(134)}`;

const UNREACHABLE = {
  absent: { dataDirectory: "/simlock", ipc: (): IpcConnector => new MemoryIpcTransport() },
  socketPathTooLong: {
    dataDirectory: LONG_DIRECTORY,
    ipc: (): IpcConnector => new MemoryIpcTransport(),
  },
  // why: what `connect` gives on a socket its user may not open (a live listener, mode 000, macOS); `normalizeIpcError` reads it as `unknown`.
  accessDenied: {
    dataDirectory: "/simlock",
    ipc: (): IpcConnector => ({
      connect: async (endpoint) => {
        const cause = Object.assign(new Error(`connect EACCES ${endpoint}`), { code: "EACCES" });
        throw new IpcError("unknown", cause.message, cause);
      },
    }),
  },
  // why: something listens and drops the connection when hello arrives.
  droppedAtHello: {
    dataDirectory: "/simlock",
    ipc: (): IpcConnector => {
      const ipc = new MemoryIpcTransport();
      void ipc.listen("/simlock/daemon.sock", (connection) => {
        connection.onData(() => void connection.close());
      });
      return ipc;
    },
  },
} as const;

const DAEMON_COMMANDS = {
  stop: ["daemon", "stop"],
  stopJson: ["daemon", "stop", "--json"],
  status: ["daemon", "status"],
  statusJson: ["daemon", "status", "--json"],
  restartJson: ["daemon", "restart", "--json"],
  install: ["daemon", "install"],
  uninstall: ["daemon", "uninstall"],
} as const;

/** why: the real CLI environment, so the socket path is resolved and its connect failure classified by the code the built CLI runs; only the transport and the service manager are fakes. */
async function runAgainst(
  failure: keyof typeof UNREACHABLE,
  role: "worker" | "gateway",
  command: keyof typeof DAEMON_COMMANDS,
) {
  const home = "/Users/me";
  const manager = new FakeServiceManager({
    state: { state: "installed", path: `/Users/me/Library/LaunchAgents/${role}.plist` },
  });
  // why: a credential from the environment, so a connect that reaches a listener reads no `admin.token` and waits on no clock.
  const output = outputCapture(
    {
      ...realCliEnvironmentPorts(),
      ipc: UNREACHABLE[failure].ipc(),
      daemonHome: {
        role,
        dataDirectory: UNREACHABLE[failure].dataDirectory,
        gatewayPresent: role === "gateway",
      },
      hostPlatform: "darwin",
      service: {
        manager,
        platform: "darwin",
        home,
        user: () => "me",
        root: join(home, ".simlock"),
        nodePath: "/Users/me/.nvm/versions/node/v22.13.0/bin/node",
        mainPath: "/Users/me/simlock/dist/daemon/main.js",
      },
    },
    { SIMLOCK_ADMIN_TOKEN: "admin-token" },
  );
  const flags = role === "gateway" ? ["--gateway"] : [];
  const exitCode = await runCli([...flags, ...DAEMON_COMMANDS[command]], output.environmentWith());
  const errorLine = output.stderr.split("\n").find((line) => line.startsWith('{"error"'));
  return {
    exitCode,
    // why: a --json answer is compared as a value, so the order of its keys is not part of the claim.
    stdout: command.endsWith("Json") && exitCode === 0 ? JSON.parse(output.stdout) : output.stdout,
    error: errorLine && (JSON.parse(errorLine) as { error: unknown }).error,
    installs: manager.installs.length,
    uninstalls: manager.uninstalls.length,
  };
}

function answered(stdout: unknown, uninstalls = 0) {
  return { exitCode: 0, stdout, error: undefined, installs: 0, uninstalls };
}

function refused(exitCode: number, code: string, message: string) {
  return { exitCode, stdout: "", error: { code, message }, installs: 0, uninstalls: 0 };
}

const REFUSALS = {
  socketPathTooLong: refused(
    2,
    "USAGE",
    `Daemon socket path is 156 bytes, but this platform allows at most 103: ${LONG_DIRECTORY}/daemon.sock. Point SIMLOCK_HOME at a shorter directory.`,
  ),
  accessDenied: refused(1, "INTERNAL", "connect EACCES /simlock/daemon.sock"),
  droppedAtHello: refused(1, "DAEMON_CONNECTION_LOST", "Daemon connection closed"),
} as const;

function absentAnswers(role: "worker" | "gateway") {
  const name = `com.callstack.simlock.${role}`;
  const path = `/Users/me/Library/LaunchAgents/${role}.plist`;
  const gateway = role === "gateway";
  return {
    stop: answered(gateway ? "Gateway not running\n" : "Daemon not running\n"),
    stopJson: answered({ status: "not-running" }),
    status: answered(
      `${gateway ? "Gateway not running" : "Daemon stopped"}\nService: installed (launchd, ${name})\n`,
    ),
    statusJson: answered({
      status: "stopped",
      service: { state: "installed", manager: "launchd", name, path },
    }),
    restartJson: answered({ status: "not-running" }),
    uninstall: answered(`Service removed: ${name} (launchd)\n`, 1),
  };
}

/** why: install with nothing listening launches a daemon, which none of these rows is about; restart's message for a dropped connection is #2579's. */
function rowsOf(failure: keyof typeof UNREACHABLE): (keyof typeof DAEMON_COMMANDS)[] {
  const all = Object.keys(DAEMON_COMMANDS) as (keyof typeof DAEMON_COMMANDS)[];
  if (failure === "absent") return all.filter((command) => command !== "install");
  if (failure === "droppedAtHello") return all.filter((command) => command !== "restartJson");
  return all;
}

describe("CLI: daemon status (ADR 0003 §11)", () => {
  it.each([
    {
      name: "the socket refuses the connection",
      error: () => new IpcError("connection-refused", "connect ECONNREFUSED", undefined),
    },
  ])("reports stopped when $name", async ({ error }) => {
    const output = outputCapture();
    await expect(
      runCli(
        ["daemon", "status", "--json"],
        output.environmentWith({
          connectExistingAdmin: async () => {
            throw error();
          },
        }),
      ),
    ).resolves.toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({ status: "stopped" });
  });

  it("distinguishes a refused handshake (socket reachable) from an absent socket", async () => {
    const output = outputCapture();
    await expect(
      runCli(
        ["daemon", "status", "--json"],
        output.environmentWith({
          connectExistingAdmin: async () => {
            throw simlockError("ADMIN_AUTHENTICATION_FAILED");
          },
        }),
      ),
    ).resolves.toBe(1);
    const parsed = JSON.parse(output.stdout) as { status: string; error: { code: string } };
    expect(parsed.status).toBe("handshake-refused");
    expect(parsed.error.code).toBe("ADMIN_AUTHENTICATION_FAILED");
  });

  it("daemon stop, status, install and uninstall answer no daemon running only when nothing listens: any other connect failure fails the command as daemon restart does, and installs or removes no service, for a worker and a gateway, in text and --json", async () => {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const failure of Object.keys(UNREACHABLE) as (keyof typeof UNREACHABLE)[]) {
      for (const role of ["worker", "gateway"] as const) {
        const absent: Record<string, unknown> = absentAnswers(role);
        for (const command of rowsOf(failure)) {
          const row = `${failure} ${role} ${command}`;
          actual[row] = await runAgainst(failure, role, command);
          expected[row] = failure === "absent" ? absent[command] : REFUSALS[failure];
        }
      }
    }
    expect(actual).toEqual(expected);
  });

  it("never auto-launches the daemon for daemon status", async () => {
    const output = outputCapture();
    let launched = false;
    await runCli(
      ["daemon", "status"],
      output.environmentWith({
        connectAdmin: async () => {
          launched = true;
          return fakeClient();
        },
        connectExistingAdmin: async () => fakeClient(),
      }),
    );
    expect(launched).toBe(false);
  });

  it("daemon status prints the Service: line and the service field in --json, for a worker or a gateway, running or stopped, and none on an unsupported platform", async () => {
    const home = "/Users/me";
    const node = "/Users/me/.nvm/versions/node/v22.13.0/bin/node";
    const main = "/Users/me/simlock/dist/daemon/main.js";
    const worker = "com.callstack.simlock.worker";
    const gateway = "com.callstack.simlock.gateway";
    const plist = (name: string) => join(home, "Library", "LaunchAgents", `${name}.plist`);
    const cases: readonly {
      readonly label: string;
      readonly role: "worker" | "gateway";
      readonly running: boolean;
      readonly state: ServiceState | undefined;
      readonly line: string | undefined;
      readonly service: Record<string, unknown> | undefined;
    }[] = [
      {
        label: "not installed, stopped",
        role: "worker",
        running: false,
        state: { state: "not-installed" },
        line: "Service: not installed",
        service: { state: "not-installed", manager: "launchd", name: worker },
      },
      {
        label: "installed, running",
        role: "worker",
        running: true,
        state: { state: "installed", path: plist(worker) },
        line: `Service: installed (launchd, ${worker})`,
        service: { state: "installed", manager: "launchd", name: worker, path: plist(worker) },
      },
      {
        label: "installed at boot, running",
        role: "worker",
        running: true,
        state: {
          state: "installed",
          path: "/Library/LaunchDaemons/x.plist",
          name: `${worker}.u501`,
          atBoot: true,
        },
        line: `Service: installed (launchd at boot, ${worker}.u501)`,
        service: {
          state: "installed",
          manager: "launchd",
          name: `${worker}.u501`,
          path: "/Library/LaunchDaemons/x.plist",
          atBoot: true,
        },
      },
      {
        label: "not loaded, running",
        role: "worker",
        running: true,
        state: { state: "not-loaded", path: plist(worker) },
        line: `Service: not loaded (launchd, ${worker}): commands start the daemon without it`,
        service: { state: "not-loaded", manager: "launchd", name: worker, path: plist(worker) },
      },
      {
        label: "Node path gone, stopped",
        role: "worker",
        running: false,
        state: { state: "broken", path: plist(worker), missing: [node] },
        line: `Service: broken (launchd, ${worker}): ${node} is gone; run simlock daemon install`,
        service: {
          state: "broken",
          manager: "launchd",
          name: worker,
          path: plist(worker),
          missing: [node],
        },
      },
      {
        label: "both paths gone, stopped",
        role: "worker",
        running: false,
        state: { state: "broken", path: plist(worker), missing: [node, main] },
        line: `Service: broken (launchd, ${worker}): ${node}, ${main} are gone; run simlock daemon install`,
        service: {
          state: "broken",
          manager: "launchd",
          name: worker,
          path: plist(worker),
          missing: [node, main],
        },
      },
      {
        label: "gateway, running",
        role: "gateway",
        running: true,
        state: { state: "installed", path: plist(gateway) },
        line: `Service: installed (launchd, ${gateway})`,
        service: { state: "installed", manager: "launchd", name: gateway, path: plist(gateway) },
      },
      {
        label: "gateway, Node path gone",
        role: "gateway",
        running: true,
        state: { state: "broken", path: plist(gateway), missing: [node] },
        line: `Service: broken (launchd, ${gateway}): ${node} is gone; run simlock --gateway daemon install`,
        service: {
          state: "broken",
          manager: "launchd",
          name: gateway,
          path: plist(gateway),
          missing: [node],
        },
      },
      {
        label: "unsupported platform",
        role: "worker",
        running: true,
        state: undefined,
        line: undefined,
        service: undefined,
      },
    ];
    for (const testCase of cases) {
      const human = await runDaemonStatus(testCase, false);
      const lines = human.stdout.trimEnd().split("\n");
      expect(
        [lines[0], ...lines.filter((line) => line.startsWith("Service:"))],
        testCase.label,
      ).toEqual([
        testCase.running ? "Daemon: running (worker)" : "Daemon stopped",
        ...(testCase.line === undefined ? [] : [testCase.line]),
      ]);
      if (testCase.line !== undefined)
        expect(lines.at(-1), `${testCase.label} last line`).toBe(testCase.line);
      const json = JSON.parse((await runDaemonStatus(testCase, true)).stdout) as {
        readonly service?: unknown;
      };
      expect(json.service, `${testCase.label} --json`).toEqual(testCase.service);
    }
  });

  // why: #2788: one table of Node pairs drives `daemon status` (text and --json) and `doctor`, so the two cannot disagree; the worker is stopped, so the warning cannot come from the daemon.
  describe("a macOS service that runs an older Node than the command (#2788)", () => {
    const worker = "com.callstack.simlock.worker";
    const agent: ServiceState = {
      state: "installed",
      path: `/Users/me/Library/LaunchAgents/${worker}.plist`,
    };
    const boot: ServiceState = {
      state: "installed",
      path: `/Library/LaunchDaemons/${worker}.u501.plist`,
      name: `${worker}.u501`,
      atBoot: true,
    };
    const rows: readonly {
      readonly label: string;
      readonly service: string | undefined;
      readonly command: string;
      readonly warns: boolean;
    }[] = [
      { label: "older minor", service: "26.13.0", command: "26.15.1", warns: true },
      { label: "same Node", service: "26.15.1", command: "26.15.1", warns: false },
      { label: "newer service", service: "26.15.1", command: "26.13.0", warns: false },
      { label: "another major, a pin", service: "24.9.0", command: "26.15.1", warns: false },
      { label: "unreadable", service: undefined, command: "26.15.1", warns: false },
      // why: compared as text, "22.9.0" is above "22.22.2" and the warning would stay silent.
      { label: "older, one digit fewer", service: "22.9.0", command: "22.22.2", warns: true },
      { label: "older, in a later major", service: "26.9.0", command: "26.13.0", warns: true },
    ];
    const warning = (name: string, service: string, command: string): string =>
      `Warning: service ${name} runs Node ${service}, this command runs ${command}. Run simlock daemon install to move it to this Node.`;

    function environmentFor(
      output: ReturnType<typeof outputCapture>,
      row: (typeof rows)[number],
      state: ServiceState,
      doctor?: boolean,
    ) {
      const manager = new FakeServiceManager({
        state,
        ...(row.service === undefined ? {} : { nodeVersion: row.service }),
      });
      return output.environmentWith({
        daemonHome: { role: "worker", dataDirectory: "/simlock", gatewayPresent: false },
        connectExistingAdmin: async () => {
          throw new IpcError("connection-refused", "connect ECONNREFUSED", undefined);
        },
        ...(doctor === true
          ? {
              connectAdmin: async () =>
                fakeClient({ runDoctor: () => Promise.resolve({ findings: [], sources: [] }) }),
            }
          : {}),
        service: {
          manager,
          platform: "darwin",
          user: () => "me",
          checkConfig: async () => {},
          home: "/Users/me",
          windowSettings: async () => [],
          nodeVersion: row.command,
          definition: async () =>
            serviceDefinition({
              role: "worker",
              root: join("/Users/me", ".simlock"),
              dataDirectory: "/simlock",
              home: "/Users/me",
              nodePath: "/Users/me/.nvm/versions/node/v22.13.0/bin/node",
              mainPath: "/Users/me/simlock/dist/daemon/main.js",
              env: {},
            }),
        },
      });
    }

    it("daemon status always names the service's Node in text and --json when it can be read, warns only for an older one of the command's major, and names a boot service by its installed name", async () => {
      const kinds = [
        { manager: "launchd", state: agent, name: worker },
        { manager: "launchd at boot", state: boot, name: `${worker}.u501` },
      ];
      for (const row of rows) {
        const node = row.service === undefined ? "" : `, Node ${row.service}`;
        for (const { manager, state, name } of kinds) {
          const label = `${row.label}, ${manager}`;
          const warned = row.warns
            ? {
                lines: [warning(name, row.service ?? "", row.command)],
                outdatedNode: { service: row.service, command: row.command },
              }
            : { lines: [], outdatedNode: undefined };
          const text = outputCapture();
          await expect(
            runCli(["daemon", "status"], environmentFor(text, row, state)),
          ).resolves.toBe(0);
          const lines = text.stdout.split("\n");
          expect(lines, label).toContain("Daemon stopped");
          expect(lines, label).toContain(`Service: installed (${manager}, ${name}${node})`);
          expect(
            lines.filter((line) => line.startsWith("Warning")),
            label,
          ).toEqual(warned.lines);

          const json = outputCapture();
          await expect(
            runCli(["daemon", "status", "--json"], environmentFor(json, row, state)),
          ).resolves.toBe(0);
          const { service } = JSON.parse(json.stdout) as { service: Record<string, unknown> };
          expect(service.state, label).toBe("installed");
          expect(service.nodeVersion, label).toBe(row.service);
          expect(service.outdatedNode, label).toEqual(warned.outdatedNode);
        }
      }
    });

    it("doctor warns on stderr with the same words and leaves its JSON report as the daemon sent it", async () => {
      for (const row of rows) {
        const output = outputCapture();

        await expect(runCli(["doctor"], environmentFor(output, row, boot, true))).resolves.toBe(0);

        expect(
          output.stderr.split("\n").filter((line) => line.startsWith("Warning")),
          row.label,
        ).toEqual(row.warns ? [warning(`${worker}.u501`, row.service ?? "", row.command)] : []);
        expect(JSON.parse(output.stdout), row.label).toEqual({ findings: [], sources: [] });
      }
    });

    it("doctor names the gateway's own install command, and says nothing when the service lookup fails", async () => {
      const older = rows[0]!;
      const doctor = async (change: (environment: CliEnvironment) => CliEnvironment) => {
        const output = outputCapture();
        const environment = change(environmentFor(output, older, agent, true));
        await expect(runCli(["doctor"], environment)).resolves.toBe(0);
        expect(JSON.parse(output.stdout)).toEqual({ findings: [], sources: [] });
        return output.stderr;
      };

      expect(
        await doctor((environment) => ({
          ...environment,
          daemonHome: { role: "gateway", dataDirectory: "/simlock", gatewayPresent: true },
        })),
      ).toContain("Run simlock --gateway daemon install to move it");
      expect(
        await doctor((environment) => ({
          ...environment,
          service: {
            ...environment.service!,
            definition: () => Promise.reject(new Error("no plist")),
          },
        })),
      ).not.toContain("Warning");
    });

    it("a service that is not installed warns of nothing and has no node field", async () => {
      const output = outputCapture();

      await expect(
        runCli(
          ["daemon", "status", "--json"],
          environmentFor(output, rows[0]!, { state: "not-installed" }),
        ),
      ).resolves.toBe(0);

      const { service } = JSON.parse(output.stdout) as { service: Record<string, unknown> };
      expect(service).toEqual({ state: "not-installed", manager: "launchd", name: worker });
    });
  });

  it("daemon status fails with the service manager's error instead of printing Daemon stopped", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      daemonHome: { role: "worker", dataDirectory: "/simlock", gatewayPresent: false },
      connectExistingAdmin: async () => {
        throw new IpcError("connection-refused", "connect ECONNREFUSED", undefined);
      },
      service: {
        manager: {
          manager: "launchd",
          state: async () => {
            throw new Error("launchctl timed out");
          },
        } as unknown as ServiceManager,
        platform: "darwin",
        user: () => "me",
        checkConfig: async () => {},
        home: "/Users/me",
        windowSettings: async () => [],
        definition: async () =>
          serviceDefinition({
            role: "worker",
            root: join("/Users/me", ".simlock"),
            dataDirectory: "/simlock",
            home: "/Users/me",
            nodePath: "/n",
            mainPath: "/m.js",
            env: {},
          }),
      },
    });

    await expect(runCli(["daemon", "status"], environment)).resolves.toBe(1);

    expect(output.stdout).not.toContain("Daemon stopped");
    expect(output.stderr).toContain("launchctl timed out");
  });

  it("asks the daemon to purge orphans only once the operator has confirmed", async () => {
    const output = outputCapture();
    const seen: unknown[] = [];

    await expect(
      runCli(
        ["doctor", "--purge-orphans"],
        output.environmentWith({
          confirm: async () => true,
          connectAdmin: async () =>
            fakeClient({
              runDoctor: (input) => {
                seen.push(input);
                return Promise.resolve({ findings: [], sources: [] });
              },
            }),
        }),
      ),
    ).resolves.toBe(0);

    expect(seen).toEqual([{ fix: false, purgeOrphans: true }]);
  });

  it("prints one stderr line per prerequisite finding, keeps the JSON report on stdout, and exits 0", async () => {
    const output = outputCapture();
    const findings = [
      {
        kind: "prerequisite-missing" as const,
        message: "The Android emulator package is not installed.",
        platform: "android" as const,
        prerequisite: "android-emulator",
        remedy: "Run `sdkmanager --install emulator`.",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "Xcode is not installed.",
        platform: "ios" as const,
        prerequisite: "xcode",
        remedy: "Run `xcode-select`.",
      },
      { deviceId: "d-1", kind: "expired-live-lease" as const, leaseId: "l-1" },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] }) }),
        }),
      ),
    ).resolves.toBe(0);

    // why: The harness has no admin credential, so a connection notice precedes these lines.
    expect(output.stderr.split("\n").filter((line) => line.startsWith("Missing"))).toEqual([
      "Missing [android] android-emulator: The Android emulator package is not installed. " +
        "Run `sdkmanager --install emulator`.",
      "Missing [ios] xcode: Xcode is not installed. Run `xcode-select`.",
    ]);
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("simlock doctor ends a prerequisite message that has no sentence stop with a period before its remedy, adds none to a message that ends in a period, an exclamation mark or a question mark, and keeps the JSON report unchanged", async () => {
    const output = outputCapture();
    const findings = [
      {
        kind: "prerequisite-missing" as const,
        message:
          "the Docker context is not found: open /home/dana/.docker/contexts/meta/abc/meta.json",
        platform: "android" as const,
        prerequisite: "redroid-context-missing",
        remedy: "Set `android.redroid.context` to a name `docker context ls` lists.",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "sdkmanager cannot run",
        platform: "android" as const,
        prerequisite: "android-jdk",
        remedy: "Install a JDK and set JAVA_HOME to it.",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "Xcode is not installed.",
        platform: "ios" as const,
        prerequisite: "xcode",
        remedy: "Run `xcode-select`.",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "Is the emulator installed?",
        platform: "android" as const,
        prerequisite: "android-emulator",
        remedy: "Run `sdkmanager --install emulator`.",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "No Android SDK found!",
        platform: "android" as const,
        prerequisite: "android-sdk",
        remedy: "Set `ANDROID_HOME`.",
      },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] }) }),
        }),
      ),
    ).resolves.toBe(0);

    expect(output.stderr.split("\n").filter((line) => line.startsWith("Missing"))).toEqual([
      "Missing [android] redroid-context-missing: the Docker context is not found: " +
        "open /home/dana/.docker/contexts/meta/abc/meta.json. " +
        "Set `android.redroid.context` to a name `docker context ls` lists.",
      "Missing [android] android-jdk: sdkmanager cannot run. Install a JDK and set JAVA_HOME to it.",
      "Missing [ios] xcode: Xcode is not installed. Run `xcode-select`.",
      "Missing [android] android-emulator: Is the emulator installed? Run `sdkmanager --install emulator`.",
      "Missing [android] android-sdk: No Android SDK found! Set `ANDROID_HOME`.",
    ]);
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("simlock doctor prints a service-broken finding to stderr, naming each missing path, and keeps the finding in the JSON report", async () => {
    const node = "/Users/me/.nvm/versions/node/v22.13.0/bin/node";
    const main = "/Users/me/simlock/dist/daemon/main.js";
    for (const testCase of [
      {
        missing: [node],
        line: `Service broken: com.callstack.simlock.worker (launchd) names missing ${node}. Run \`simlock daemon install\` again.`,
      },
      {
        missing: [node, main],
        line: `Service broken: com.callstack.simlock.worker (launchd) names missing ${node}, ${main}. Run \`simlock daemon install\` again.`,
      },
    ]) {
      const output = outputCapture();
      const findings = [
        {
          kind: "service-broken" as const,
          manager: "launchd" as const,
          name: "com.callstack.simlock.worker",
          missing: testCase.missing,
          remedy: "Run `simlock daemon install` again.",
        },
      ];

      await expect(
        runCli(
          ["doctor"],
          output.environmentWith({
            connectAdmin: async () =>
              fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] }) }),
          }),
        ),
      ).resolves.toBe(0);

      expect(output.stderr.split("\n").filter((line) => line.startsWith("Service broken"))).toEqual(
        [testCase.line],
      );
      expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
    }
  });

  it("simlock doctor prints a boot-service-needs-screen finding to stderr with its remedy, before a broken service whose remedy needs it done first, exits 0 and keeps it in the JSON report", async () => {
    const output = outputCapture();
    const findings = [
      {
        kind: "service-broken" as const,
        manager: "launchd" as const,
        name: "com.callstack.simlock.worker.u501",
        missing: ["/gone/node"],
        remedy: "Install again.",
      },
      {
        kind: "boot-service-needs-screen" as const,
        name: "com.callstack.simlock.worker.u501",
        setting: "ios.simulator.headless",
        message: "No screen.",
        remedy: "Fix it.",
      },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] }) }),
        }),
      ),
    ).resolves.toBe(0);

    expect(output.stderr).toContain(
      "Warning [boot-service-needs-screen] No screen. Fix it.\nService broken: com.callstack.simlock.worker.u501 ",
    );
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("simlock doctor prints a driver-advisory finding to stderr as `Warning [<platform>] <code>: <message>`", async () => {
    const output = outputCapture();
    const findings = [
      {
        code: "device-profile-hidden",
        kind: "driver-advisory" as const,
        message: '"Pixel 9" in devices.xml is not used',
        platform: "android" as const,
      },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] } as never) }),
        }),
      ),
    ).resolves.toBe(0);

    expect(output.stderr.split("\n")).toContain(
      'Warning [android] device-profile-hidden: "Pixel 9" in devices.xml is not used',
    );
  });

  it("simlock doctor writes `Unavailable [<platform>] <reason>: <detail>` on stderr for a driver-unavailable finding and prints the report on stdout unchanged", async () => {
    const output = outputCapture();
    const findings = [
      {
        detail: "Refusing the ios device set: bad. Restart the daemon.",
        kind: "driver-unavailable" as const,
        platform: "ios" as const,
        reason: "invalid-device-set",
      },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] } as never) }),
        }),
      ),
    ).resolves.toBe(0);

    expect(output.stderr.split("\n")).toContain(
      "Unavailable [ios] invalid-device-set: Refusing the ios device set: bad. Restart the daemon.",
    );
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("simlock doctor writes agent-device  fail  <message>; <remedy> on stderr for a module-unavailable finding, one line of at most 500 characters per part, after the advisory, prerequisite and warm-pool lines, prints the report on stdout unchanged, and exits 0", async () => {
    const output = outputCapture();
    const findings = [
      {
        kind: "module-unavailable" as const,
        module: "agent-device",
        message: `found 0.20.3,\n  need ${"x".repeat(600)}`,
        remedy: `install agent-device 0.21.28 or later,\nthen ${"y".repeat(600)}`,
      },
      {
        kind: "warm-pool-target-unreachable" as const,
        message: "iOS 27.0 is not installed",
        platform: "ios" as const,
        reason: "runtime-missing" as const,
        remedy: "run simlock component install ios 27.0",
        target: "iPhone 17 / 27.0 / full",
      },
      {
        kind: "prerequisite-missing" as const,
        message: "Xcode is not installed.",
        platform: "ios" as const,
        prerequisite: "xcode",
        remedy: "Run `xcode-select`.",
      },
      {
        code: "slim-runtime-unsupported",
        kind: "driver-advisory" as const,
        message: "detail",
        platform: "ios" as const,
      },
    ];

    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] } as never) }),
        }),
      ),
    ).resolves.toBe(0);

    const lines = output.stderr.split("\n");
    const index = lines.findIndex((line) => line.startsWith("agent-device  fail  "));
    expect(index).toBeGreaterThan(-1);
    expect(lines[index]).toBe(
      `agent-device  fail  found 0.20.3, need ${"x".repeat(500 - "found 0.20.3, need ".length)}; ${("install agent-device 0.21.28 or later, then " + "y".repeat(600)).slice(0, 500)}`,
    );
    expect(lines.filter((line) => line.startsWith("agent-device"))).toHaveLength(1);
    for (const earlier of ["Warning [ios]", "Missing [ios]", "warm-pool-target-unreachable"]) {
      expect(lines.findIndex((line) => line.startsWith(earlier))).toBeLessThan(index);
      expect(lines.findIndex((line) => line.startsWith(earlier))).toBeGreaterThan(-1);
    }
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("simlock doctor writes <module>  fail  … for a finding of another module", async () => {
    const output = outputCapture();
    const findings = [
      {
        kind: "module-unavailable" as const,
        message: "needs\n  tmux",
        module: "other-mod",
        remedy: "install tmux",
      },
      {
        kind: "module-unavailable" as const,
        message: "needs tmux.",
        module: "stopped-mod",
        remedy: "install tmux",
      },
    ];

    await runCli(
      ["doctor"],
      output.environmentWith({
        connectAdmin: async () =>
          fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] } as never) }),
      }),
    );

    expect(output.stderr.split("\n")).toContain("other-mod  fail  needs tmux; install tmux");
    expect(output.stderr.split("\n")).toContain("stopped-mod  fail  needs tmux; install tmux");
    expect(output.stderr).not.toContain("agent-device");
  });

  it("simlock doctor writes Warning [<module>] <message> <remedy> for a module-advisory finding, escaped, beside a module-unavailable line", async () => {
    const advisory = {
      kind: "module-advisory" as const,
      message: "fseventsd uses 28.0 GB\u001b[31m",
      module: "fseventsd",
      remedy: "Restart it.",
    };
    const unavailable = {
      kind: "module-unavailable" as const,
      message: "needs tmux",
      module: "other-mod",
      remedy: "install tmux",
    };
    const run = async (findings: readonly unknown[]) => {
      const output = outputCapture();
      await runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] } as never) }),
        }),
      );
      return output.stderr.split("\n").filter((line) => line !== "" && !line.startsWith("{"));
    };

    const alone = await run([advisory]);
    expect(alone).toHaveLength(1);
    expect(alone[0]).toMatch(/^Warning \[fseventsd\] fseventsd uses 28\.0 GB\S* Restart it\.$/);
    expect(alone[0]).not.toContain("\u001b");
    expect(await run([advisory, unavailable])).toHaveLength(2);
  });

  it("simlock doctor writes Warning [<kind>] <message> <remedy> for each finding about the daemon's own setup, escaped, and exits 0", async () => {
    const findings = (
      [
        "uplink-unencrypted",
        "http-exposed",
        "operator-token-never-expires",
        "proxy-signs-in-operators",
        "alert-destination-private",
        "node-lacks-security-fixes",
        "update-unverified",
      ] as const
    ).map((kind) => ({ kind, message: "Found\u001b[31m.", remedy: "Fix it." }));
    const output = outputCapture();
    await expect(
      runCli(
        ["doctor"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({ runDoctor: () => Promise.resolve({ findings, sources: [] }) }),
        }),
      ),
    ).resolves.toBe(0);

    const lines = output.stderr.split("\n").filter((line) => line.startsWith("Warning"));
    expect(lines).toHaveLength(findings.length);
    findings.forEach(({ kind }, index) => {
      expect(lines[index]).toMatch(new RegExp(`^Warning \\[${kind}\\] Found\\S* Fix it\\.$`));
    });
    expect(output.stderr).not.toContain("\u001b");
    expect(JSON.parse(output.stdout)).toEqual({ findings, sources: [] });
  });

  it("keeps --purge-orphans off the wire when --fix is all that was asked for", async () => {
    const output = outputCapture();
    const seen: unknown[] = [];

    await expect(
      runCli(
        ["doctor", "--fix"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({
              runDoctor: (input) => {
                seen.push(input);
                return Promise.resolve({ findings: [], sources: [] });
              },
            }),
        }),
      ),
    ).resolves.toBe(0);

    // why: The upgrade contract: `doctor --fix` running unattended in CI never becomes
    // destructive on its own (ADR 0001, decision 6).
    expect(seen).toEqual([{ fix: true, purgeOrphans: false }]);
  });

  it.each([
    ["declined", async () => false],
    // why: Explicitly absent: the shared harness defaults `confirm` to an auto-yes, so leaving it
    // out would test the default rather than the no-terminal case.
    ["unavailable", undefined],
  ] as const)(
    "refuses --purge-orphans and contacts nobody when confirmation is %s",
    async (_case, confirm) => {
      const output = outputCapture();
      let connected = false;

      await expect(
        runCli(
          ["doctor", "--purge-orphans"],
          output.environmentWith({
            // why: `exactOptionalPropertyTypes`: an explicitly-absent confirm has to be spread in,
            // not passed as `undefined`.
            ...(confirm === undefined ? { confirm: undefined } : { confirm }),
            connectAdmin: async () => {
              connected = true;
              return fakeClient();
            },
          }),
        ),
      ).resolves.toBe(2);

      expect(connected).toBe(false);
      expect(JSON.parse(output.stderr)).toEqual({
        error: { code: "USAGE", message: expect.stringContaining("--yes") },
      });
    },
  );

  it("takes --yes as the confirmation, so an unattended purge needs no terminal", async () => {
    const output = outputCapture();
    const seen: unknown[] = [];

    await expect(
      runCli(
        ["doctor", "--purge-orphans", "--yes"],
        output.environmentWith({
          confirm: async () => {
            throw new Error("--yes must not ask");
          },
          connectAdmin: async () =>
            fakeClient({
              runDoctor: (input) => {
                seen.push(input);
                return Promise.resolve({ findings: [], sources: [] });
              },
            }),
        }),
      ),
    ).resolves.toBe(0);

    expect(seen).toEqual([{ fix: false, purgeOrphans: true }]);
  });
});
