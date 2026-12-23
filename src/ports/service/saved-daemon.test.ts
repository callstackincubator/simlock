import { dirname } from "node:path";
import { describe, expect, it } from "vitest";

import { FakeClock } from "../clock/index.js";
import { MemoryFilesystem } from "../filesystem/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";
import {
  LaunchdServiceManager,
  serviceDefinition,
  SystemdServiceManager,
  TaskSchedulerServiceManager,
  type ServiceDefinition,
  type ServiceManagerName,
} from "./index.js";
import { FakeLaunchd, SkippingClock } from "./testing.js";

const ENV = { PATH: "/usr/bin:/opt/a=b", ANDROID_HOME: "/sdk & more", JAVA_HOME: "/jdk" };
const done = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const refused = { code: 1, stdout: "", stderr: "no" };

function definitionFor(
  manager: ServiceManagerName,
  role: "worker" | "gateway" = "worker",
): ServiceDefinition {
  return serviceDefinition({
    manager,
    role,
    root: "/Users/me/.simlock",
    dataDirectory: role === "gateway" ? "/Users/me/.simlock/gateway" : "/Users/me/.simlock",
    home: "/Users/me",
    nodePath: "/opt/node/bin/node",
    mainPath: "/opt/simlock/dist/daemon/main.js",
    env: ENV,
  });
}

const asWritten = ({ args, command, environment }: ServiceDefinition) => ({
  command,
  args,
  environment,
});

describe("saved", () => {
  // why: launchd's paths are POSIX, and a Windows host joins them with `\`.
  it.skipIf(process.platform === "win32")(
    "reads back from launchd what an install wrote, at login and before login, with the launcher and without, and nothing without a service",
    async () => {
      for (const launcher of [true, false]) {
        const definition = definitionFor("launchd");
        const filesystem = new MemoryFilesystem();
        if (launcher) {
          const program = "/opt/simlock/dist/bin/Simlock.app/Contents/MacOS/simlock-daemon";
          await filesystem.mkdirp(dirname(program));
          await filesystem.writeFileAtomic(program, "program");
        }
        const manager = new LaunchdServiceManager({
          runner: new FakeLaunchd(filesystem),
          filesystem,
          uid: 501,
          clock: new SkippingClock(),
        });
        expect(await manager.saved(definition)).toBeUndefined();
        await manager.install(definition);
        expect(await manager.saved(definition), "at login").toEqual(asWritten(definition));
        await manager.install(definition, { atBoot: { user: "me", home: "/Users/me" } });
        expect(await manager.isAtBoot(definition)).toBe(true);
        expect(await manager.saved(definition), "before login").toEqual(asWritten(definition));
      }
    },
  );

  it("reads back from systemd what an install wrote", async () => {
    for (const role of ["worker", "gateway"] as const) {
      const definition = definitionFor("systemd", role);
      const filesystem = new MemoryFilesystem();
      const manager = new SystemdServiceManager({
        clock: new FakeClock(0),
        filesystem,
        runner: new ScriptedProcessRunner([
          { match: { command: "systemctl", args: ["--user", "daemon-reload"] }, result: done() },
          {
            match: { command: "systemctl", args: ["--user", "enable", "--now", /./] },
            result: done(),
          },
        ]),
      });
      expect(await manager.saved(definition)).toBeUndefined();
      await manager.install(definition);
      expect(await manager.saved(definition), role).toEqual(asWritten(definition));
    }
  });

  it("reads back from Task Scheduler what an install wrote, and nothing for a task that is not there or not Simlock's", async () => {
    const definition = definitionFor("task-scheduler", "gateway");
    const filesystem = new MemoryFilesystem();
    let xml = "";
    const installing = new ScriptedProcessRunner([
      {
        match: { command: "whoami", args: [/./, /./, /./, /./] },
        result: done('"pc\\me","S-1-5"'),
      },
      { match: { command: "schtasks", args: ["/end", "/tn", definition.name] }, result: refused },
      {
        match: { command: "schtasks", args: ["/create", "/tn", /./, "/xml", /./, "/f"] },
        result: done(),
        onSpawn: async ([, , , , path = ""]) => {
          xml = await filesystem.readFile(path);
        },
      },
    ]);
    await new TaskSchedulerServiceManager({
      filesystem,
      runner: installing,
      systemRoot: "C:\\Windows",
    }).install(definition);

    const saved = (result: { code: number; stdout: string; stderr: string }) =>
      new TaskSchedulerServiceManager({
        filesystem,
        runner: new ScriptedProcessRunner([
          { match: { command: "cmd.exe", args: ["/d", "/c", /schtasks \/query/] }, result },
        ]),
      }).saved(definition);
    expect(await saved(done(xml))).toEqual(asWritten(definition));
    expect(await saved(refused)).toBeUndefined();
    expect(await saved(done("<Task><Arguments>notepad</Arguments></Task>"))).toBeUndefined();
  });
});

describe("startChoices", () => {
  it("on macOS names what each start lacks, asks for no password, and gives a gateway no start before login", async () => {
    const filesystem = new MemoryFilesystem();
    const launchd = new FakeLaunchd(filesystem);
    launchd.approved = false;
    launchd.onPasswordPrompt = () => expect.unreachable("sudo asked for a password");
    const manager = new LaunchdServiceManager({
      runner: launchd,
      filesystem,
      uid: 501,
      clock: new FakeClock(0),
    });
    const worker = definitionFor("launchd");
    expect(await manager.startChoices(worker)).toEqual({ atLogin: {}, atBoot: {} });
    expect(launchd.commands.some((command) => command.startsWith("sudo"))).toBe(false);

    launchd.atScreen = false;
    launchd.groups = "staff";
    expect(await manager.startChoices(worker)).toEqual({
      atLogin: { refused: "needs you logged in at this Mac's screen" },
      atBoot: { refused: "needs an administrator account" },
    });
    launchd.approved = true;
    expect(await manager.startChoices(worker), "a sudo rule of their own").toMatchObject({
      atBoot: {},
    });
    expect(await manager.startChoices(definitionFor("launchd", "gateway"))).not.toHaveProperty(
      "atBoot",
    );
  });

  it("on Linux and Windows offers a start at login only, and refuses it with no session", async () => {
    const linux = (code: number) =>
      new SystemdServiceManager({
        clock: new FakeClock(0),
        filesystem: new MemoryFilesystem(),
        runner: new ScriptedProcessRunner([
          {
            match: { command: "systemctl", args: ["--user", "show-environment"] },
            result: { ...done(), code },
          },
        ]),
      }).startChoices();
    expect(await linux(0)).toEqual({ atLogin: {} });
    expect(await linux(1)).toEqual({
      atLogin: { refused: "needs a login session of yours, or linger" },
    });

    const windows = new TaskSchedulerServiceManager({
      filesystem: new MemoryFilesystem(),
      runner: new ScriptedProcessRunner([
        { match: { command: "cmd.exe", args: ["/d", "/c", /whoami/] }, result: refused },
      ]),
    });
    expect(await windows.startChoices()).toEqual({
      atLogin: { refused: "needs you logged in at this machine's screen" },
    });
  });
});
