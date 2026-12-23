import { dirname } from "node:path";

import { describe, expect, it } from "vitest";

import { FakeClock } from "../clock/index.js";
import { MemoryFilesystem } from "../filesystem/index.js";
import {
  type ProcessResult,
  type ProcessRunner,
  type ProcessRunOptions,
} from "../process/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";
import {
  LaunchdServiceManager,
  productionServiceManager,
  SystemdServiceManager,
  serviceDefinition,
  type ServiceDefinition,
} from "./service-manager.js";
import { ServiceFailedError } from "./service-restore.js";
import { TaskSchedulerServiceManager } from "./task-scheduler-service.js";
import { parsePlist, type PlistValue } from "./test-launchd.js";

/** why: after a bootout the adapter asks launchd until the job is gone. */
const gone = (target: string | RegExp) => ({
  match: { command: "launchctl", args: ["print", target] },
  result: { code: 113, stdout: "", stderr: "" },
});

/** why: a change first notes whether launchd has the service that is there, so that a failure can put it back. */
const noted = (target: string | RegExp, code = 0) => ({
  match: { command: "launchctl", args: ["print", target] },
  result: { code, stdout: "", stderr: "" },
});

const home = "/Users/me";
const root = "/Users/me/.simlock";

function definitionFor(
  role: "worker" | "gateway",
  env: NodeJS.ProcessEnv = {},
  nodePath = "/opt/node/bin/node",
): ServiceDefinition {
  return serviceDefinition({
    role,
    root,
    dataDirectory: role === "gateway" ? `${root}/gateway` : root,
    home,
    nodePath,
    mainPath: "/opt/simlock/dist/daemon/main.js",
    env,
  });
}

async function installed(
  definition: ServiceDefinition,
  filesystem = new MemoryFilesystem(),
): Promise<{
  readonly plist: { [key: string]: PlistValue };
  readonly filesystem: MemoryFilesystem;
}> {
  const runner = new ScriptedProcessRunner([
    {
      match: { command: "launchctl", args: ["bootout", /.*/] },
      result: { code: 113, stdout: "", stderr: "" },
    },
    gone(/^gui\/501\/./),
    {
      match: { command: "launchctl", args: ["bootstrap", /^gui\/\d+$/, definition.path] },
      result: { code: 0, stdout: "", stderr: "" },
    },
  ]);
  await new LaunchdServiceManager({
    runner,
    filesystem,
    uid: 501,
    clock: new FakeClock(0),
  }).install(definition);
  expect(await filesystem.exists(definition.path), "the plist exists").toBe(true);
  const plist = parsePlist(await filesystem.readFile(definition.path));
  return { plist: plist as { [key: string]: PlistValue }, filesystem };
}

// why: `SystemdServiceManager` is a part of the service module that `index.ts` does not export, so its units are read from the file.
describe("LaunchdServiceManager (#830)", () => {
  // why: launchd and systemd are not on Windows, and these files are read back by `/` path.
  it.skipIf(process.platform === "win32")(
    "launchd reads the plist install wrote: arguments, saved variables, service keys, the Interactive process type and log paths",
    async () => {
      const saved = {
        SIMLOCK_DRIVERS_MODULE: "/x/drivers.js",
        PATH: "/usr/bin:/opt/bin&sbin:/odd<dir>",
        ANDROID_HOME: "/sdk",
        ANDROID_SDK_ROOT: "/sdk",
        ANDROID_AVD_HOME: "/avd",
        ANDROID_USER_HOME: "/auser",
        ANDROID_PREFS_ROOT: "/aprefs",
        ANDROID_SDK_HOME: "/ahome",
        JAVA_HOME: "/jdk",
        DEVELOPER_DIR: "/Xcode/Developer",
      };
      const cases = [
        {
          label: "worker, every saved variable set, secrets present in the shell",
          role: "worker" as const,
          env: { ...saved, SIMLOCK_ADMIN_TOKEN: "secret", SIMLOCK_AGENT_ID: "agent" },
          nodePath: undefined,
          arguments: ["/usr/bin/env", "/opt/node/bin/node", "/opt/simlock/dist/daemon/main.js"],
          variables: { SIMLOCK_HOME: root, ...saved },
          logPath: `${root}/daemon.log`,
        },
        {
          label: "gateway, no variable set",
          role: "gateway" as const,
          env: {},
          nodePath: undefined,
          arguments: [
            "/usr/bin/env",
            "/opt/node/bin/node",
            "/opt/simlock/dist/daemon/main.js",
            "--gateway",
          ],
          variables: { SIMLOCK_HOME: root },
          logPath: `${root}/gateway/daemon.log`,
        },
        {
          label: "worker, Node path holding =: no env, Node first",
          role: "worker" as const,
          env: {},
          nodePath: "/opt/a=b/bin/node",
          arguments: ["/opt/a=b/bin/node", "/opt/simlock/dist/daemon/main.js"],
          variables: { SIMLOCK_HOME: root },
          logPath: `${root}/daemon.log`,
        },
      ];

      for (const testCase of cases) {
        const definition = definitionFor(testCase.role, testCase.env, testCase.nodePath);
        const { plist, filesystem } = await installed(definition);
        const raw = await filesystem.readFile(definition.path);
        if ("PATH" in testCase.env) {
          expect(raw, `${testCase.label}: XML-escaped`).toContain(
            "/usr/bin:/opt/bin&amp;sbin:/odd&lt;dir&gt;",
          );
        }
        expect(plist, testCase.label).toEqual({
          Label: definition.name,
          ProgramArguments: testCase.arguments,
          EnvironmentVariables: testCase.variables,
          RunAtLoad: true,
          KeepAlive: { SuccessfulExit: false },
          AbandonProcessGroup: true,
          ExitTimeOut: 300,
          ProcessType: "Interactive",
          StandardOutPath: testCase.logPath,
          StandardErrorPath: testCase.logPath,
        });
      }
    },
  );

  // why: launchd and systemd are not on Windows, and these files are read back by `/` path.
  it.skipIf(process.platform === "win32")(
    "install creates daemon.log at 0600 in a data directory it creates owner-only when they are missing, and keeps a log that exists",
    async () => {
      // why: a directory the memory filesystem creates without a mode is already 0700, so the
      // mode install asks for is read from the call it makes, not from the directory.
      class RecordingFilesystem extends MemoryFilesystem {
        readonly directories: Array<{ path: string; mode: number | undefined }> = [];
        override async mkdirp(path: string, options?: { readonly mode?: number }): Promise<void> {
          this.directories.push({ path, mode: options?.mode });
          await super.mkdirp(path, options);
        }
      }
      const definition = definitionFor("worker");
      const recording = new RecordingFilesystem();
      const created = await installed(definition, recording);
      expect((await created.filesystem.stat(definition.logPath)).mode).toBe(0o600);
      expect(recording.directories).toContainEqual({ path: root, mode: 0o700 });

      const existing = new MemoryFilesystem();
      await existing.mkdirp(root);
      await existing.writeFileAtomic(definition.logPath, "earlier line\n", { mode: 0o640 });
      await installed(definition, existing);
      expect(await existing.readFile(definition.logPath)).toBe("earlier line\n");
      expect((await existing.stat(definition.logPath)).mode).toBe(0o640);
    },
  );

  it("daemon install on an installed service rewrites the plist, still through /usr/bin/env, and loads it again", async () => {
    const oldShape = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node/bin/node</string>
    <string>/opt/simlock/dist/daemon/main.js</string>
  </array>
</dict>
</plist>
`;
    const cases = [
      { label: "same paths", nodePath: "/opt/node/bin/node", earlier: undefined },
      { label: "a changed Node path", nodePath: "/opt/node-24/bin/node", earlier: undefined },
      {
        label: "an earlier plist in the old shape",
        nodePath: "/opt/node-24/bin/node",
        earlier: oldShape,
      },
    ];
    for (const testCase of cases) {
      const filesystem = new MemoryFilesystem();
      const first = definitionFor("worker");
      await installed(first, filesystem);
      if (testCase.earlier !== undefined) {
        await filesystem.writeFileAtomic(first.path, testCase.earlier);
      }
      const second = { ...first, command: testCase.nodePath };
      const runner = new ScriptedProcessRunner([
        noted(`gui/501/${first.name}`),
        { match: { command: "launchctl", args: ["bootout", `gui/501/${first.name}`] } },
        gone(`gui/501/${first.name}`),
        { match: { command: "launchctl", args: ["bootstrap", "gui/501", first.path] } },
      ]);

      await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).install(second);

      expect(
        runner.calls.map((call) => call.args.slice(0, 2)),
        testCase.label,
      ).toEqual([
        ["print", `gui/501/${first.name}`],
        ["bootout", `gui/501/${first.name}`],
        ["print", `gui/501/${first.name}`],
        ["bootstrap", "gui/501"],
      ]);
      const plist = parsePlist(await filesystem.readFile(first.path)) as {
        ProgramArguments: string[];
      };
      expect(plist.ProgramArguments.slice(0, 2), testCase.label).toEqual([
        "/usr/bin/env",
        testCase.nodePath,
      ]);
    }
  });

  it("uninstall unloads the service and deletes its plist, and a service that was not loaded is no error", async () => {
    for (const bootoutCode of [0, 113]) {
      const filesystem = new MemoryFilesystem();
      const definition = definitionFor("worker");
      await installed(definition, filesystem);
      const runner = new ScriptedProcessRunner([
        noted(`gui/501/${definition.name}`, bootoutCode),
        {
          match: { command: "launchctl", args: ["bootout", `gui/501/${definition.name}`] },
          result: { code: bootoutCode, stdout: "", stderr: "" },
        },
        gone(`gui/501/${definition.name}`),
      ]);

      await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).uninstall(definition);

      expect(runner.calls[0]?.options.timeoutMs, `code ${String(bootoutCode)}`).toBe(10_000);
      expect(await filesystem.exists(definition.path), `code ${String(bootoutCode)}`).toBe(false);
    }
  });

  it("state answers not-installed without asking launchd, broken before not-loaded, else installed or not-loaded by launchctl print", async () => {
    const definition = definitionFor("worker");
    const nodePath = definition.command;
    const mainPath = definition.args[0] ?? "";
    const plutil = {
      command: "plutil",
      args: ["-convert", "json", "-o", "-", definition.path],
    };
    const printed = { command: "launchctl", args: ["print", `gui/501/${definition.name}`] };
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const programArguments = ok(JSON.stringify({ ProgramArguments: [nodePath, mainPath] }));
    const envArguments = ok(
      JSON.stringify({ ProgramArguments: ["/usr/bin/env", nodePath, mainPath] }),
    );
    const plistShapes = [
      { label: "old shape", plist: programArguments },
      { label: "env shape", plist: envArguments },
    ];
    const cases = [
      {
        label: "no plist",
        present: [],
        plist: false,
        script: [],
        state: { state: "not-installed" },
      },
      {
        label: "Node path gone",
        present: [mainPath],
        plist: true,
        script: [{ match: plutil, result: programArguments }],
        state: { state: "broken", path: definition.path, missing: [nodePath] },
      },
      {
        label: "main.js gone",
        present: [nodePath],
        plist: true,
        script: [{ match: plutil, result: programArguments }],
        state: { state: "broken", path: definition.path, missing: [mainPath] },
      },
      {
        label: "both paths gone, launchd not asked",
        present: [],
        plist: true,
        script: [{ match: plutil, result: programArguments }],
        state: { state: "broken", path: definition.path, missing: [nodePath, mainPath] },
      },
      {
        label: "whole and loaded",
        present: [nodePath, mainPath],
        plist: true,
        script: [
          { match: plutil, result: programArguments },
          { match: printed, result: ok("") },
        ],
        state: { state: "installed", path: definition.path },
      },
      {
        label: "whole, launchd has not loaded it",
        present: [nodePath, mainPath],
        plist: true,
        script: [
          { match: plutil, result: programArguments },
          { match: printed, result: { code: 113, stdout: "", stderr: "Could not find service" } },
        ],
        state: { state: "not-loaded", path: definition.path },
      },
    ];
    const shapes = cases.flatMap((base) =>
      plistShapes.map((shape) => ({
        ...base,
        label: `${base.label}, ${shape.label}`,
        script: base.script.map((step) =>
          step.match === plutil ? { match: plutil, result: shape.plist } : step,
        ),
      })),
    );
    for (const testCase of shapes) {
      const filesystem = new MemoryFilesystem();
      for (const present of testCase.present) {
        await filesystem.mkdirp(dirname(present));
        await filesystem.writeFileAtomic(present, "");
      }
      if (testCase.plist) {
        await filesystem.mkdirp(dirname(definition.path));
        await filesystem.writeFileAtomic(definition.path, "<plist/>");
      }
      const runner = new ScriptedProcessRunner(testCase.script);

      const state = await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).state(definition);

      expect(state, testCase.label).toEqual(testCase.state);
      expect(runner.calls.length, testCase.label).toBe(testCase.script.length);
      for (const call of runner.calls) expect(call.options.timeoutMs, testCase.label).toBe(10_000);
    }
  });

  it("state fails with SERVICE_FAILED when plutil cannot read the plist", async () => {
    const definition = definitionFor("worker");
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, "not a plist");
    const runner = new ScriptedProcessRunner([
      {
        match: { command: "plutil", args: ["-convert", "json", "-o", "-", definition.path] },
        result: { code: 1, stdout: "", stderr: "Unexpected character n\nsecond line" },
      },
    ]);

    const state = new LaunchdServiceManager({
      runner,
      filesystem,
      uid: 501,
      clock: new FakeClock(0),
    }).state(definition);

    await expect(state).rejects.toBeInstanceOf(ServiceFailedError);
    await expect(state).rejects.toThrow(
      `plutil -convert json -o - ${definition.path} failed: Unexpected character n`,
    );
  });

  it("install stops on a daemon.log error that is not 'already exists'", async () => {
    class DeniedLogFilesystem extends MemoryFilesystem {
      override async writeFileExclusive(): Promise<void> {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
    }
    const definition = definitionFor("worker");
    const runner = new ScriptedProcessRunner([
      { match: { command: "launchctl", args: ["bootout", /.*/] } },
    ]);

    const install = new LaunchdServiceManager({
      runner,
      filesystem: new DeniedLogFilesystem(),
      uid: 501,
      clock: new FakeClock(0),
    }).install(definition);

    await expect(install).rejects.toThrow("denied");
  });

  it("productionServiceManager is the launchd adapter on macOS, the systemd adapter on Linux, the Task Scheduler adapter on Windows and nothing elsewhere", () => {
    const dependencies = {
      runner: new ScriptedProcessRunner([]),
      filesystem: new MemoryFilesystem(),
      uid: 501,
      clock: new FakeClock(0),
    };
    expect(productionServiceManager("darwin", dependencies)).toBeInstanceOf(LaunchdServiceManager);
    expect(productionServiceManager("linux", dependencies)).toBeInstanceOf(SystemdServiceManager);
    expect(productionServiceManager("win32", dependencies)).toBeInstanceOf(
      TaskSchedulerServiceManager,
    );
    expect(productionServiceManager("freebsd", dependencies)).toBeUndefined();
  });

  it("start kickstarts the loaded service", async () => {
    const definition = definitionFor("worker");
    const runner = new ScriptedProcessRunner([
      {
        match: { command: "launchctl", args: ["print", `gui/501/${definition.name}`] },
        result: { code: 0, stdout: "\tstate = not running\n", stderr: "" },
      },
      {
        match: { command: "launchctl", args: ["kickstart", `gui/501/${definition.name}`] },
        result: { code: 0, stdout: "", stderr: "" },
      },
    ]);

    await new LaunchdServiceManager({
      runner,
      filesystem: new MemoryFilesystem(),
      uid: 501,
      clock: new FakeClock(0),
    }).start(definition);

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls.map((call) => call.options.timeoutMs)).toEqual([10_000, 10_000]);
  });

  // why: #2788: the Node the service runs is read from its plist with the worker stopped, from the
  // LaunchDaemon when one is there, and anything unreadable is `undefined`, never an error.
  it("nodeVersion runs the Node the plist names, from the agent or the LaunchDaemon, and answers undefined for a plist, a program or an answer it cannot read", async () => {
    const definition = definitionFor("worker");
    const bootPath = `/Library/LaunchDaemons/${definition.name}.u501.plist`;
    const stub = "/opt/node-v22.9.0/bin/node";
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const plutil = (path: string) => ({
      command: "plutil",
      args: ["-convert", "json", "-o", "-", path],
    });
    const plistOf = (...args: string[]) => ok(JSON.stringify({ ProgramArguments: args }));
    const version = (program: string) => ({ command: program, args: ["--version"] });
    const cases: readonly {
      readonly label: string;
      readonly at: string | undefined;
      readonly script: ConstructorParameters<typeof ScriptedProcessRunner>[0];
      readonly expected: string | undefined;
    }[] = [
      {
        label: "agent, env shape",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: plistOf("/usr/bin/env", stub, "/m.js") },
          { match: version(stub), result: ok("v22.9.0\n") },
        ],
        expected: "22.9.0",
      },
      {
        label: "agent, a path with = runs directly",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: plistOf("/opt/a=b/node", "/m.js") },
          { match: version("/opt/a=b/node"), result: ok("v26.13.0\n") },
        ],
        expected: "26.13.0",
      },
      {
        label: "LaunchDaemon, read instead of the agent",
        at: bootPath,
        script: [
          { match: plutil(bootPath), result: plistOf("/usr/bin/env", stub, "/m.js") },
          { match: version(stub), result: ok("v24.9.0\n") },
        ],
        expected: "24.9.0",
      },
      { label: "no plist", at: undefined, script: [], expected: undefined },
      {
        label: "plutil cannot read it",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: { code: 1, stdout: "", stderr: "bad" } },
        ],
        expected: undefined,
      },
      {
        label: "no program in the plist",
        at: definition.path,
        script: [{ match: plutil(definition.path), result: plistOf() }],
        expected: undefined,
      },
      {
        label: "the Node is gone or cannot be run",
        at: definition.path,
        script: [{ match: plutil(definition.path), result: plistOf("/usr/bin/env", stub) }],
        expected: undefined,
      },
      {
        label: "the Node exits with an error",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: plistOf("/usr/bin/env", stub) },
          { match: version(stub), result: { code: 126, stdout: "", stderr: "denied" } },
        ],
        expected: undefined,
      },
      {
        label: "the Node hangs",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: plistOf("/usr/bin/env", stub) },
          { match: version(stub), result: { code: null, stdout: "", stderr: "" } },
        ],
        expected: undefined,
      },
      {
        label: "the answer is no version",
        at: definition.path,
        script: [
          { match: plutil(definition.path), result: plistOf("/usr/bin/env", stub) },
          { match: version(stub), result: ok("hello\n") },
        ],
        expected: undefined,
      },
    ];
    for (const testCase of cases) {
      const filesystem = new MemoryFilesystem();
      if (testCase.at !== undefined) {
        await filesystem.mkdirp(dirname(testCase.at));
        await filesystem.writeFileAtomic(testCase.at, "<plist/>");
      }
      const runner = new ScriptedProcessRunner(testCase.script);

      const found = await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).nodeVersion(definition);

      expect(found, testCase.label).toBe(testCase.expected);
      for (const call of runner.calls) expect(call.options.timeoutMs, testCase.label).toBeTruthy();
      const asked = runner.calls.filter((call) => call.args[0] === "--version");
      for (const call of asked) expect(call.options.env, testCase.label).toEqual({});
    }
  });
});

const linuxHome = "/home/me";
const linuxRoot = "/home/me/.simlock";

function systemdDefinition(
  role: "worker" | "gateway",
  env: NodeJS.ProcessEnv = {},
): ServiceDefinition {
  return serviceDefinition({
    manager: "systemd",
    role,
    root: linuxRoot,
    dataDirectory: role === "gateway" ? `${linuxRoot}/gateway` : linuxRoot,
    home: linuxHome,
    nodePath: "/usr/bin/node",
    mainPath: "/opt/simlock/dist/daemon/main.js",
    env,
  });
}

type Unit = Record<string, Record<string, string[]>>;

// why: the test reads the unit the way systemd does, as sections of keys that may repeat, so it
// does not depend on the order or the spacing the adapter writes.
function parseUnit(text: string): Unit {
  const unit: Unit = {};
  let section = "";
  for (const line of text.split("\n")) {
    const header = /^\[(\w+)\]$/.exec(line);
    if (header !== null) {
      section = header[1] ?? "";
      unit[section] = {};
    } else if (line.includes("=") && section !== "") {
      const [key = "", ...rest] = line.split("=");
      (unit[section]![key] ??= []).push(rest.join("="));
    }
  }
  return unit;
}

const bus = "Failed to connect to bus: No medium found";
const systemctl = (...args: string[]) => ({ command: "systemctl", args: ["--user", ...args] });
const reply = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });

class MissingSystemctlRunner implements ProcessRunner {
  readonly calls: string[] = [];
  async run(
    command: string,
    args: readonly string[],
    _options?: ProcessRunOptions,
  ): Promise<ProcessResult> {
    this.calls.push([command, ...args].join(" "));
    throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
  }
  spawn(): never {
    throw new Error("unused");
  }
  spawnStreaming(): never {
    throw new Error("unused");
  }
}

describe("SystemdServiceManager (#832)", () => {
  const definition = systemdDefinition("worker");
  const unit = `${definition.name}.service`;

  async function put(filesystem: MemoryFilesystem, path: string, text = ""): Promise<void> {
    await filesystem.mkdirp(dirname(path));
    await filesystem.writeFileAtomic(path, text);
  }

  async function checkUnitText(): Promise<void> {
    const saved = { PATH: "/usr/bin:/opt/bin", ANDROID_HOME: "/sdk", JAVA_HOME: "/jdk" };
    const textCases = [
      {
        label: "worker, saved variables set, secrets in the shell",
        role: "worker" as const,
        env: { ...saved, SIMLOCK_ADMIN_TOKEN: "secret" },
        execStart: "/usr/bin/node /opt/simlock/dist/daemon/main.js",
        environment: [
          `"SIMLOCK_HOME=${linuxRoot}"`,
          '"PATH=/usr/bin:/opt/bin"',
          '"ANDROID_HOME=/sdk"',
          '"JAVA_HOME=/jdk"',
        ],
        log: `append:${linuxRoot}/daemon.log`,
      },
      {
        label: "gateway, no variable set",
        role: "gateway" as const,
        env: {},
        execStart: "/usr/bin/node /opt/simlock/dist/daemon/main.js --gateway",
        environment: [`"SIMLOCK_HOME=${linuxRoot}"`],
        log: `append:${linuxRoot}/gateway/daemon.log`,
      },
    ];
    for (const testCase of textCases) {
      const definition = systemdDefinition(testCase.role, testCase.env);
      const filesystem = new MemoryFilesystem();
      const runner = new ScriptedProcessRunner([
        { match: systemctl("daemon-reload"), result: reply(0) },
        { match: systemctl("enable", "--now", `${definition.name}.service`), result: reply(0) },
      ]);

      await new SystemdServiceManager({ runner, filesystem }).install(definition);

      expect(await filesystem.exists(definition.path), `${testCase.label}: unit exists`).toBe(true);
      expect(parseUnit(await filesystem.readFile(definition.path)), testCase.label).toEqual({
        Unit: { Description: [`simlock ${testCase.role} daemon`], StartLimitIntervalSec: ["0"] },
        Service: {
          ExecStart: [testCase.execStart],
          Environment: testCase.environment,
          Restart: ["on-failure"],
          RestartSec: ["10"],
          KillMode: ["process"],
          TimeoutStopSec: ["300"],
          StandardOutput: [testCase.log],
          StandardError: [testCase.log],
        },
        Install: { WantedBy: ["default.target"] },
      });
      expect(
        runner.calls.map((call) => call.args.join(" ")),
        testCase.label,
      ).toEqual(["--user daemon-reload", `--user enable --now ${definition.name}.service`]);
      for (const call of runner.calls) expect(call.options.timeoutMs, testCase.label).toBe(10_000);
      expect((await filesystem.stat(definition.logPath)).mode, testCase.label).toBe(0o600);
    }
  }

  function checkUnitPath(): void {
    const name = systemdDefinition("worker").name;
    const pathCases = [
      { xdg: "/xdg/config", path: `/xdg/config/systemd/user/${name}.service` },
      { xdg: "relative/config", path: `${linuxHome}/.config/systemd/user/${name}.service` },
      { xdg: undefined, path: `${linuxHome}/.config/systemd/user/${name}.service` },
    ];
    for (const testCase of pathCases) {
      const env = testCase.xdg === undefined ? {} : { XDG_CONFIG_HOME: testCase.xdg };
      expect(systemdDefinition("worker", env).path, String(testCase.xdg)).toBe(testCase.path);
    }
  }

  async function checkStart(): Promise<void> {
    const started = new ScriptedProcessRunner([
      { match: systemctl("start", unit), result: reply(0) },
    ]);
    await new SystemdServiceManager({ runner: started, filesystem: new MemoryFilesystem() }).start(
      definition,
    );
    expect(started.calls[0]?.options.timeoutMs).toBe(10_000);
    const refused = new SystemdServiceManager({
      runner: new ScriptedProcessRunner([
        { match: systemctl("start", unit), result: reply(1, "", "Unit not found.\nsecond") },
      ]),
      filesystem: new MemoryFilesystem(),
    }).start(definition);
    await expect(refused).rejects.toBeInstanceOf(ServiceFailedError);
    await expect(refused).rejects.toThrow(`systemctl --user start ${unit} failed: Unit not found.`);
  }

  async function checkInstallFailures(): Promise<void> {
    const failures = [
      {
        label: "no user bus",
        runner: new ScriptedProcessRunner([
          { match: systemctl("daemon-reload"), result: reply(1, "", `${bus}\nmore`) },
        ]),
        message: `systemctl --user daemon-reload failed: ${bus}`,
      },
      {
        label: "enable refused",
        runner: new ScriptedProcessRunner([
          { match: systemctl("daemon-reload"), result: reply(0) },
          { match: systemctl("enable", "--now", unit), result: reply(1, "", "Boom") },
        ]),
        message: `systemctl --user enable --now ${unit} failed: Boom`,
      },
      {
        label: "systemctl missing",
        runner: new MissingSystemctlRunner(),
        message: "systemctl --user daemon-reload failed: spawn systemctl ENOENT",
      },
    ];
    for (const testCase of failures) {
      const filesystem = new MemoryFilesystem();
      const install = new SystemdServiceManager({ runner: testCase.runner, filesystem }).install(
        definition,
      );
      await expect(install, testCase.label).rejects.toBeInstanceOf(ServiceFailedError);
      await expect(install, testCase.label).rejects.toThrow(testCase.message);
      expect(await filesystem.exists(definition.path), testCase.label).toBe(false);
    }
  }

  async function checkStates(): Promise<void> {
    const node = definition.command;
    const main = definition.args[0] ?? "";
    const isEnabled = (result: ReturnType<typeof reply>) => ({
      match: systemctl("is-enabled", unit),
      result,
    });
    const unitText = (execStart: string) => `[Service]\nExecStart=${execStart}\n`;
    const stateCases = [
      {
        label: "no unit file",
        present: [],
        text: undefined,
        script: [],
        state: { state: "not-installed" },
      },
      {
        label: "Node path gone",
        present: [main],
        text: unitText(`${node} ${main}`),
        script: [],
        state: { state: "broken", path: definition.path, missing: [node] },
      },
      {
        label: "both paths gone",
        present: [],
        text: unitText(`${node} ${main}`),
        script: [],
        state: { state: "broken", path: definition.path, missing: [node, main] },
      },
      {
        label: "no readable ExecStart",
        present: [node, main],
        text: "[Service]\nRestart=on-failure\n",
        script: [],
        state: { state: "broken", path: definition.path, missing: [definition.path] },
      },
      {
        label: "enabled",
        present: [node, main],
        text: unitText(`${node} ${main}`),
        script: [isEnabled(reply(0, "enabled\n"))],
        state: { state: "installed", path: definition.path },
      },
      {
        label: "disabled",
        present: [node, main],
        text: unitText(`${node} ${main}`),
        script: [isEnabled(reply(1, "disabled\n"))],
        state: { state: "not-loaded", path: definition.path },
      },
      {
        label: "no user bus",
        present: [node, main],
        text: unitText(`${node} ${main}`),
        script: [isEnabled(reply(1, "", bus))],
        state: { state: "not-loaded", path: definition.path },
      },
    ];
    const filesystem = new MemoryFilesystem();
    for (const path of [node, main]) await put(filesystem, path);
    await put(filesystem, definition.path, unitText(`${node} ${main}`));
    const missing = new MissingSystemctlRunner();
    expect(
      await new SystemdServiceManager({ runner: missing, filesystem }).state(definition),
      "systemctl missing",
    ).toEqual({ state: "not-loaded", path: definition.path });
    for (const testCase of stateCases) {
      const filesystem = new MemoryFilesystem();
      for (const present of testCase.present) await put(filesystem, present);
      if (testCase.text !== undefined) await put(filesystem, definition.path, testCase.text);
      const runner = new ScriptedProcessRunner(testCase.script);

      const state = await new SystemdServiceManager({ runner, filesystem }).state(definition);

      expect(state, testCase.label).toEqual(testCase.state);
      expect(runner.calls.length, testCase.label).toBe(testCase.script.length);
      for (const call of runner.calls) expect(call.options.timeoutMs, testCase.label).toBe(10_000);
    }
  }

  async function checkUninstall(): Promise<void> {
    const enabled = { match: systemctl("is-enabled", unit), result: reply(0, "enabled\n") };
    const removal = new MemoryFilesystem();
    await put(removal, definition.path, "[Service]\n");
    const removeRunner = new ScriptedProcessRunner([
      enabled,
      { match: systemctl("disable", "--now", unit), result: reply(0) },
      { match: systemctl("daemon-reload"), result: reply(0) },
    ]);
    await new SystemdServiceManager({ runner: removeRunner, filesystem: removal }).uninstall(
      definition,
    );
    expect(removeRunner.calls.map((call) => call.args.join(" "))).toEqual([
      `--user is-enabled ${unit}`,
      `--user disable --now ${unit}`,
      "--user daemon-reload",
    ]);
    expect(await removal.exists(definition.path)).toBe(false);

    const kept = new MemoryFilesystem();
    await put(kept, definition.path, "[Service]\n");
    const refusal = new SystemdServiceManager({
      runner: new ScriptedProcessRunner([
        enabled,
        { match: systemctl("disable", "--now", unit), result: reply(1, "", "Nope") },
        enabled,
      ]),
      filesystem: kept,
    }).uninstall(definition);
    await expect(refusal).rejects.toBeInstanceOf(ServiceFailedError);
    await expect(refusal).rejects.toThrow(`systemctl --user disable --now ${unit} failed: Nope`);
    expect(await kept.exists(definition.path)).toBe(true);

    const reloadFails = new MemoryFilesystem();
    await put(reloadFails, definition.path, "[Service]\nExecStart=a b\n");
    const reload = new SystemdServiceManager({
      runner: new ScriptedProcessRunner([
        enabled,
        { match: systemctl("disable", "--now", unit), result: reply(0) },
        { match: systemctl("daemon-reload"), result: reply(1, "", "Reload refused") },
        { match: systemctl("daemon-reload"), result: reply(0) },
        { match: systemctl("enable", "--now", unit), result: reply(0) },
      ]),
      filesystem: reloadFails,
    }).uninstall(definition);
    await expect(reload).rejects.toThrow(`systemctl --user daemon-reload failed: Reload refused`);
    expect(await reloadFails.readFile(definition.path)).toBe("[Service]\nExecStart=a b\n");

    const stuck = new MemoryFilesystem();
    await put(stuck, definition.path, "[Service]\n");
    const timeout = new SystemdServiceManager({
      runner: new ScriptedProcessRunner([
        enabled,
        {
          match: systemctl("disable", "--now", unit),
          result: { code: null, stdout: "", stderr: "" },
        },
        enabled,
      ]),
      filesystem: stuck,
    }).uninstall(definition);
    await expect(timeout).rejects.toBeInstanceOf(ServiceFailedError);
    await expect(timeout).rejects.toThrow(
      `systemctl --user disable --now ${unit} did not finish within 10 s`,
    );
    expect(await stuck.exists(definition.path)).toBe(true);
  }

  // why: launchd and systemd are not on Windows, and these files are read back by `/` path.
  it.skipIf(process.platform === "win32")(
    "an operator on Linux installs, starts and removes a systemd user unit",
    async () => {
      await checkUnitText();
      checkUnitPath();
      await checkStart();
      await checkInstallFailures();
      await checkStates();
      await checkUninstall();
    },
  );
});

// why: ADR 0134: the LaunchDaemon a macOS worker may run as, written and driven through sudo.
describe("LaunchdServiceManager at boot (#2733)", () => {
  const account = { user: "me", home };
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const sudo = (...args: (string | RegExp)[]) => ({ command: "sudo", args: ["-n", ...args] });

  // why: `sudo -v` asks, and `sudo -n true` shows that later steps find the approval.
  const approved = [
    { match: { command: "sudo", args: ["-v"] }, result: ok() },
    { match: { command: "sudo", args: ["-n", "/usr/bin/true"] }, result: ok() },
  ];
  const bootOf = (definition: ServiceDefinition) => ({
    bootName: `${definition.name}.u501`,
    bootPath: `/Library/LaunchDaemons/${definition.name}.u501.plist`,
  });

  // why: root writes the plist from its standard input, so nothing the user can change is copied by root.
  const plistWrite = (bootPath: string) => [
    {
      match: sudo(
        "/usr/bin/install",
        "-o",
        "root",
        "-g",
        "wheel",
        "-m",
        "644",
        "/dev/null",
        bootPath,
      ),
      result: ok(),
    },
    { match: sudo("/usr/bin/tee", bootPath), result: ok() },
  ];
  const plistWritten = (runner: ScriptedProcessRunner): string =>
    runner.calls.find((call) => call.args[1] === "/usr/bin/tee")?.options.input ?? "";

  it.skipIf(process.platform === "win32")(
    "install --at-boot asks sudo once, removes the agent, installs a root-owned LaunchDaemon that runs as the user, and loads it into the system domain",
    async () => {
      const definition = definitionFor("worker");
      const { bootName, bootPath } = bootOf(definition);
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(dirname(definition.path));
      await filesystem.writeFileAtomic(definition.path, "<plist/>");
      const runner = new ScriptedProcessRunner([
        noted(`gui/501/${definition.name}`),
        { match: { command: "id", args: ["-gn", "me"] }, result: ok("staff\n") },
        ...approved,
        {
          match: { command: "launchctl", args: ["bootout", `gui/501/${definition.name}`] },
          result: ok(),
        },
        gone(`gui/501/${definition.name}`),
        { match: sudo("/bin/launchctl", "bootout", `system/${bootName}`), result: reply(113) },
        gone(`system/${bootName}`),
        ...plistWrite(bootPath),
        { match: sudo("/bin/launchctl", "bootstrap", "system", bootPath), result: ok() },
      ]);

      await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).install(definition, {
        atBoot: account,
      });

      expect(runner.calls.map((call) => [call.command, ...call.args].join(" "))).toHaveLength(11);
      const sudoCalls = runner.calls.filter((call) => call.command === "sudo");
      expect(sudoCalls[0]?.options.timeoutMs, "the password prompt gets time").toBe(120_000);
      expect(
        sudoCalls.every((call) => call.options.keepsTerminal === true),
        "sudo asks on the terminal, and finds its approval only from there",
      ).toBe(true);
      expect(await filesystem.exists(definition.path), "the agent's plist is gone").toBe(false);
      const plist = parsePlist(plistWritten(runner)) as { [key: string]: PlistValue };
      expect(plist).toMatchObject({
        Label: bootName,
        UserName: "me",
        GroupName: "staff",
        KeepAlive: { SuccessfulExit: false },
        AbandonProcessGroup: true,
        ExitTimeOut: 300,
        EnvironmentVariables: { SIMLOCK_HOME: root, HOME: home, USER: "me" },
      });
      expect(plist).not.toHaveProperty("LimitLoadToSessionType");
    },
  );

  it.each([
    {
      label: "fails",
      load: reply(5, "", "Bootstrap failed: 5: Input/output error"),
      message: "failed: Bootstrap failed: 5",
    },
    { label: "hangs", load: { ...reply(0), code: null }, message: "did not finish within 10 s" },
  ])(
    "install --at-boot whose load $label removes the LaunchDaemon and fails with SERVICE_FAILED",
    async ({ load, message }) => {
      const definition = definitionFor("worker");
      const { bootPath } = bootOf(definition);
      const runner = new ScriptedProcessRunner([
        { match: { command: "id", args: ["-gn", "me"] }, result: ok("staff\n") },
        ...approved,
        { match: { command: "launchctl", args: ["bootout", /.*/] }, result: reply(113) },
        gone(/^gui/),
        { match: sudo("/bin/launchctl", "bootout", /.*/), result: reply(113) },
        gone(/^system/),
        ...plistWrite(bootPath),
        {
          match: sudo("/bin/launchctl", "bootstrap", "system", bootPath),
          result: load,
        },
        { match: sudo("/bin/rm", "-f", bootPath), result: ok() },
      ]);

      const install = new LaunchdServiceManager({
        runner,
        filesystem: new MemoryFilesystem(),
        uid: 501,
        clock: new FakeClock(0),
      }).install(definition, { atBoot: account });

      await expect(install).rejects.toThrow(ServiceFailedError);
      await expect(install).rejects.toThrow(
        `sudo -n /bin/launchctl bootstrap system ${bootPath} ${message}`,
      );
      expect(runner.calls.filter((call) => call.command === "sudo").at(-1)?.args).toEqual([
        "-n",
        "/bin/rm",
        "-f",
        bootPath,
      ]);
    },
  );

  it("prepare refuses what cannot work and changes nothing: a declined password, a sudo that keeps no approval, and a login service with nobody logged in at the screen", async () => {
    const definition = definitionFor("worker");
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dirname(definition.path));
    await filesystem.writeFileAtomic(definition.path, "<plist/>");
    const manager = (script: ConstructorParameters<typeof ScriptedProcessRunner>[0]) =>
      new LaunchdServiceManager({
        runner: new ScriptedProcessRunner(script),
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      });

    const declined = manager([
      { match: { command: "sudo", args: ["-v"] }, result: reply(1, "", "Sorry, try again.") },
    ]).prepare(definition, "install", { atBoot: account });
    await expect(declined).rejects.toThrow("sudo -v failed: Sorry, try again.");

    const forgets = manager([
      { match: { command: "sudo", args: ["-v"] }, result: ok() },
      {
        match: { command: "sudo", args: ["-n", "/usr/bin/true"] },
        result: reply(1, "", "a password is required"),
      },
    ]).prepare(definition, "install", { atBoot: account });
    await expect(forgets, "sudo keeps no approval").rejects.toThrow("does not remember it");

    const nobody = manager([
      { match: { command: "launchctl", args: ["print", "gui/501"] }, result: reply(113) },
    ]).prepare(definition, "install", {});
    await expect(nobody).rejects.toThrow(ServiceFailedError);
    await expect(nobody).rejects.toThrow("simlock daemon install --at-boot");

    expect(await filesystem.exists(definition.path), "the agent stays").toBe(true);
  });

  it("install --at-boot over the same loaded LaunchDaemon asks for no password, and another Node path asks", async () => {
    const definition = definitionFor("worker");
    const { bootName, bootPath } = bootOf(definition);
    const filesystem = new MemoryFilesystem();
    const id = { match: { command: "id", args: ["-gn", "me"] }, result: ok("staff\n") };
    const first = new ScriptedProcessRunner([
      id,
      ...approved,
      { match: { command: "launchctl", args: ["bootout", /.*/] }, result: reply(113) },
      gone(/^gui/),
      { match: sudo("/bin/launchctl", "bootout", /.*/), result: reply(113) },
      gone(/^system/),
      ...plistWrite(bootPath),
      { match: sudo("/bin/launchctl", "bootstrap", "system", bootPath), result: ok() },
    ]);
    await new LaunchdServiceManager({
      runner: first,
      filesystem,
      uid: 501,
      clock: new FakeClock(0),
    }).install(definition, {
      atBoot: account,
    });
    await filesystem.mkdirp(dirname(bootPath));
    await filesystem.writeFileAtomic(bootPath, plistWritten(first));

    const printed = {
      match: { command: "launchctl", args: ["print", `system/${bootName}`] },
      result: ok(),
    };
    const agent = {
      match: { command: "launchctl", args: ["bootout", `gui/501/${definition.name}`] },
      result: reply(113),
    };
    const again = new ScriptedProcessRunner([
      id,
      printed,
      printed,
      id,
      printed,
      agent,
      gone(`gui/501/${definition.name}`),
    ]);
    const manager = new LaunchdServiceManager({
      runner: again,
      filesystem,
      uid: 501,
      clock: new FakeClock(0),
    });
    await manager.prepare(definition, "install", { atBoot: account });
    await manager.install(definition, { atBoot: account });
    expect(again.calls.map((call) => call.command)).not.toContain("sudo");

    const moved = new ScriptedProcessRunner([id, ...approved]);
    await new LaunchdServiceManager({
      runner: moved,
      filesystem,
      uid: 501,
      clock: new FakeClock(0),
    }).prepare({ ...definition, command: "/opt/other/node" }, "install", { atBoot: account });
    expect(moved.calls.map((call) => call.args)).toContainEqual(["-v"]);
  });

  it("state reads an installed LaunchDaemon before the agent: installed, not loaded or broken, each marked at boot", async () => {
    const definition = definitionFor("worker");
    const { bootName, bootPath } = bootOf(definition);
    const nodePath = definition.command;
    const mainPath = definition.args[0] ?? "";
    const plutil = { command: "plutil", args: ["-convert", "json", "-o", "-", bootPath] };
    const printed = { command: "launchctl", args: ["print", `system/${bootName}`] };
    const plist = ok(JSON.stringify({ ProgramArguments: ["/usr/bin/env", nodePath, mainPath] }));
    const cases = [
      {
        label: "loaded",
        present: [nodePath, mainPath],
        print: ok(),
        state: { state: "installed", path: bootPath, name: bootName, atBoot: true },
      },
      {
        label: "not loaded",
        present: [nodePath, mainPath],
        print: reply(113),
        state: { state: "not-loaded", path: bootPath, name: bootName, atBoot: true },
      },
      {
        label: "Node gone",
        present: [mainPath],
        print: undefined,
        state: {
          state: "broken",
          path: bootPath,
          missing: [nodePath],
          name: bootName,
          atBoot: true,
        },
      },
    ];
    for (const testCase of cases) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(dirname(bootPath));
      await filesystem.writeFileAtomic(bootPath, "<plist/>");
      await filesystem.mkdirp(dirname(definition.path));
      await filesystem.writeFileAtomic(definition.path, "<agent/>");
      for (const path of testCase.present) {
        await filesystem.mkdirp(dirname(path));
        await filesystem.writeFileAtomic(path, "");
      }
      const runner = new ScriptedProcessRunner([
        { match: plutil, result: plist },
        ...(testCase.print === undefined ? [] : [{ match: printed, result: testCase.print }]),
      ]);
      const state = await new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).state(definition);
      expect(state, testCase.label).toEqual(testCase.state);
    }
  });

  it("start kickstarts the LaunchDaemon as the user, without sudo, and a failure is SERVICE_FAILED", async () => {
    const definition = definitionFor("worker");
    const { bootName, bootPath } = bootOf(definition);
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dirname(bootPath));
    await filesystem.writeFileAtomic(bootPath, "<plist/>");
    const match = { command: "launchctl", args: ["kickstart", `system/${bootName}`] };
    const start = (result: ReturnType<typeof ok>) =>
      new LaunchdServiceManager({
        runner: new ScriptedProcessRunner([
          { match: { command: "launchctl", args: ["print", `system/${bootName}`] }, result: ok() },
          { match, result },
        ]),
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      }).start(definition);

    await start(ok());
    await expect(start(reply(1, "", "Operation not permitted"))).rejects.toThrow(
      `launchctl kickstart system/${bootName} failed: Operation not permitted`,
    );
  });

  it("a login install and an uninstall remove an installed LaunchDaemon through sudo", async () => {
    const definition = definitionFor("worker");
    const { bootName, bootPath } = bootOf(definition);
    const removal = [
      noted(`system/${bootName}`),
      ...approved,
      { match: sudo("/bin/launchctl", "bootout", `system/${bootName}`), result: ok() },
      gone(`system/${bootName}`),
      { match: sudo("/bin/rm", "-f", bootPath), result: ok() },
      {
        match: { command: "launchctl", args: ["bootout", `gui/501/${definition.name}`] },
        result: reply(113),
      },
      gone(`gui/501/${definition.name}`),
    ];
    for (const action of ["install", "uninstall"] as const) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(dirname(bootPath));
      await filesystem.writeFileAtomic(bootPath, "<plist/>");
      const runner = new ScriptedProcessRunner([
        ...removal,
        ...(action === "install"
          ? [
              {
                match: { command: "launchctl", args: ["bootstrap", "gui/501", definition.path] },
                result: ok(),
              },
            ]
          : []),
      ]);
      const manager = new LaunchdServiceManager({
        runner,
        filesystem,
        uid: 501,
        clock: new FakeClock(0),
      });
      await (action === "install" ? manager.install(definition) : manager.uninstall(definition));
      const commands = runner.calls.map((call) => [call.command, ...call.args].join(" "));
      expect(commands.slice(1, 6), action).toEqual([
        "sudo -v",
        "sudo -n /usr/bin/true",
        `sudo -n /bin/launchctl bootout system/${bootName}`,
        `launchctl print system/${bootName}`,
        `sudo -n /bin/rm -f ${bootPath}`,
      ]);
      expect(await filesystem.exists(definition.path), `${action}: the agent's plist`).toBe(
        action === "install",
      );
    }
  });
});
