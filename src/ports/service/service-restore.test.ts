import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import {
  LaunchdServiceManager,
  restoring,
  serviceDefinition,
  type ServiceInstallOptions,
  ServiceLostError,
  type ServiceManagerName,
  SystemdServiceManager,
  TaskSchedulerServiceManager,
} from "./index.js";
import { FakeLaunchd, SkippingClock } from "./testing.js";

const HOME = "/Users/me";
const LOGIN: ServiceInstallOptions = {};
const BOOT: ServiceInstallOptions = { atBoot: { user: "me", home: HOME } };

function definitionOf(manager: ServiceManagerName, copy: string) {
  return serviceDefinition({
    manager,
    role: "worker",
    root: `${HOME}/.simlock`,
    dataDirectory: `${HOME}/.simlock`,
    home: HOME,
    nodePath: `/opt/${copy}/node`,
    mainPath: `/opt/${copy}/dist/daemon/main.js`,
    env: { PATH: `/${copy}/bin`, ANDROID_HOME: `/sdk/${copy}` },
  });
}

async function filesOf(filesystem: MemoryFilesystem, folder = "/"): Promise<object> {
  const found: Record<string, unknown> = {};
  for (const name of await filesystem.readdir(folder)) {
    const path = join(folder, name);
    const { kind } = await filesystem.stat(path);
    if (kind === "directory") Object.assign(found, await filesOf(filesystem, path));
    else if (!path.endsWith(".sock")) found[path] = await filesystem.readFile(path);
  }
  return found;
}

async function mac(launchers: readonly string[] = ["old", "new"]) {
  const filesystem = new MemoryFilesystem();
  for (const copy of launchers) {
    const program = `/opt/${copy}/dist/bin/Simlock.app/Contents/MacOS/simlock-daemon`;
    await filesystem.mkdirp(dirname(program));
    await filesystem.writeFileAtomic(program, `program of ${copy}`);
  }
  const launchd = new FakeLaunchd(filesystem);
  const manager = new LaunchdServiceManager({
    runner: launchd,
    filesystem,
    uid: 501,
    clock: new SkippingClock(),
  });
  return { filesystem, launchd, manager };
}

// why: launchd's paths are POSIX, and a Windows host joins them with `\`.
describe.skipIf(process.platform === "win32")("a change of a macOS service that fails", () => {
  const before = definitionOf("launchd", "old");
  const after = definitionOf("launchd", "new");

  it("brings back the service that was there, with its kind of start, its Node, its copy of the launcher and every value, and runs it", async () => {
    for (const [from, was] of [
      ["login", LOGIN],
      ["boot", BOOT],
    ] as const) {
      for (const [to, options] of [
        ["login", LOGIN],
        ["boot", BOOT],
      ] as const) {
        for (const launchers of [["old", "new"], ["old"], ["new"], []]) {
          const label = `${from} to ${to}, launcher in ${launchers.join(" and ") || "neither"}`;
          const { filesystem, launchd, manager } = await mac(launchers);
          await manager.install(before, was);
          const files = await filesOf(filesystem);

          let loads = 0;
          launchd.onLoad = () => {
            loads += 1;
            launchd.refusesLoads = loads === 1;
          };
          const install = manager.install(after, options);
          // why: a LaunchDaemon on the launcher keeps its plist, so nothing is loaded and nothing can fail.
          if (from === "boot" && to === "boot" && launchers.length === 2) {
            await install;
            continue;
          }
          await expect(install, label).rejects.toThrow("bootstrap");
          await expect(install, label).rejects.not.toBeInstanceOf(ServiceLostError);
          expect(await filesOf(filesystem), label).toEqual(files);
          expect(await manager.state(before), label).toMatchObject(
            from === "boot" ? { atBoot: true } : {},
          );
          const job = from === "boot" ? `system/${before.name}.u501` : `gui/501/${before.name}`;
          expect(launchd.isRunning(job), label).toBe(true);
          expect(launchd.startedNodes.at(-1), label).toBe("/opt/old/node");
        }
      }
    }
  });

  it("brings it back when the service was written and the step after it fails, and takes a first service away again", async () => {
    const { filesystem, launchd, manager } = await mac();
    const none = await filesOf(filesystem);
    const broken = async (options: ServiceInstallOptions) => {
      await manager.install(after, options);
      throw new Error("The worker did not start");
    };
    for (const options of [LOGIN, BOOT]) {
      const first = restoring(manager, after, undefined, () => broken(options));
      await expect(first).rejects.toThrow("The worker did not start");
      expect(await manager.saved(after)).toBeUndefined();
      const { [after.logPath]: _log, ...files } = (await filesOf(filesystem)) as Record<
        string,
        string
      >;
      expect(files).toEqual(none);
    }

    await manager.install(before, LOGIN);
    const files = await filesOf(filesystem);
    const second = restoring(manager, after, undefined, () => broken(BOOT));
    await expect(second).rejects.toThrow("The worker did not start");
    expect(await filesOf(filesystem)).toEqual(files);
    expect(launchd.isRunning(`gui/501/${before.name}`)).toBe(true);
  });

  it("touches nothing for a password that is refused, also when the service was not loaded", async () => {
    const { launchd, manager } = await mac();
    await manager.install(before, BOOT);
    await launchd.run("sudo", ["-n", "/bin/launchctl", "bootout", `system/${before.name}.u501`]);
    await launchd.run("launchctl", ["print", `system/${before.name}.u501`]);
    launchd.approved = false;
    launchd.sudo = "refuses";
    const from = launchd.commands.length;
    await expect(manager.install(after, LOGIN)).rejects.toThrow("incorrect password");
    expect(launchd.commands.slice(from).filter((line) => line === "sudo -v")).toHaveLength(1);
    expect(await manager.isAtBoot(before)).toBe(true);
  });

  it("says that the service is lost, how to install it again and why, when putting it back fails too", async () => {
    const { launchd, manager } = await mac();
    await manager.install(before, LOGIN);
    launchd.refusesLoads = true;
    const lost = await manager.install(after, LOGIN).catch((error: unknown) => error);
    expect(lost).toBeInstanceOf(ServiceLostError);
    expect(lost).toMatchObject({ remains: "not-loaded", name: "ServiceFailedError" });
    expect(String(lost)).toContain("is not loaded any more: putting it back failed too");
    expect(String(lost)).toMatch(/To install it again: simlock daemon install$/);
    expect(await manager.saved(before), "its values wait for the next try").toMatchObject({
      command: "/opt/old/node",
      environment: { PATH: "/old/bin" },
    });

    const other = await mac();
    await other.manager.install(before, BOOT);
    other.launchd.onLoad = () => {
      other.launchd.refusesLoads = true;
      other.launchd.approved = false;
      other.launchd.sudo = "refuses";
    };
    const gone = await other.manager.install(after, LOGIN).catch((error: unknown) => error);
    expect(gone).toMatchObject({ remains: "gone" });
    expect(String(gone)).toContain("is gone: putting it back failed too");
    expect(String(gone)).toMatch(/simlock daemon install --at-boot$/);
  });

  it("puts a removed service back when its removal fails half way", async () => {
    const { filesystem, launchd, manager } = await mac();
    await manager.install(before, BOOT);
    const files = await filesOf(filesystem);
    const run = launchd.run.bind(launchd);
    let refusals = 0;
    launchd.run = async (command, args, options) => {
      if (args[1] !== "/bin/rm" || refusals > 0) return run(command, args, options);
      refusals += 1;
      return { code: 1, stdout: "", stderr: "rm: denied" };
    };
    await expect(manager.uninstall(before)).rejects.toThrow("rm: denied");
    expect(await filesOf(filesystem)).toEqual(files);
    expect(launchd.isRunning(`system/${before.name}.u501`)).toBe(true);
  });
});

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const no = (stderr = "Boom"): ProcessResult => ({ code: 1, stdout: "", stderr });

function runnerOf(
  answer: (command: string, args: readonly string[]) => ProcessResult | Promise<ProcessResult>,
): ProcessRunner {
  const unused = (): never => {
    throw new Error("unused");
  };
  return {
    run: async (command, args) => answer(command, args),
    spawn: unused,
    spawnStreaming: unused,
  };
}

describe("a change of a service that fails on the other systems", () => {
  it("brings back the systemd unit and turns it on again, and says so when it cannot", async () => {
    const [before, after] = [definitionOf("systemd", "old"), definitionOf("systemd", "new")];
    const filesystem = new MemoryFilesystem();
    let enabled = false;
    let refusals = 0;
    const calls: string[] = [];
    const manager = new SystemdServiceManager({
      filesystem,
      runner: runnerOf((_command, args) => {
        const verb = args[1] ?? "";
        calls.push(verb);
        if (verb === "is-enabled") return enabled ? ok("enabled\n") : no();
        if (verb === "enable" && refusals > 0) {
          refusals -= 1;
          enabled = false;
          return no();
        }
        if (verb === "enable" || verb === "disable") enabled = verb === "enable";
        return ok();
      }),
    });

    refusals = 1;
    await expect(manager.install(after)).rejects.toThrow("enable --now");
    expect(await manager.saved(after), "a first unit is gone again").toBeUndefined();

    await manager.install(before);
    const text = await filesystem.readFile(before.path);
    refusals = 1;
    await expect(manager.install(after)).rejects.not.toBeInstanceOf(ServiceLostError);
    expect(await filesystem.readFile(before.path)).toBe(text);
    expect({ enabled, last: calls.slice(-2) }).toEqual({
      enabled: true,
      last: ["daemon-reload", "enable"],
    });

    refusals = 2;
    await expect(manager.install(after)).rejects.toMatchObject({ remains: "not-loaded" });
    expect(await filesystem.readFile(before.path)).toBe(text);
  });

  it("registers the Windows task again as it was when the step after its change fails", async () => {
    const [before, after] = [
      definitionOf("task-scheduler", "old"),
      definitionOf("task-scheduler", "new"),
    ];
    const filesystem = new MemoryFilesystem();
    let task: string | undefined;
    const manager = new TaskSchedulerServiceManager({
      filesystem,
      systemRoot: "C:\\Windows",
      runner: runnerOf(async (command, args) => {
        if (command === "whoami") return ok('"pc\\me","S-1-5"');
        if (command === "cmd.exe") return task === undefined ? no() : ok(task);
        if (args[0] === "/create") task = await filesystem.readFile(args[4] ?? "");
        if (args[0] === "/delete") task = undefined;
        return ok();
      }),
    });
    const broken = () =>
      restoring(manager, after, undefined, async () => {
        await manager.install(after);
        throw new Error("The worker did not start");
      });
    await expect(broken()).rejects.toThrow("The worker did not start");
    expect(await manager.saved(after)).toBeUndefined();

    await manager.install(before);
    await expect(broken()).rejects.toThrow("The worker did not start");
    expect(await manager.saved(after)).toMatchObject({
      command: "/opt/old/node",
      environment: { PATH: "/old/bin" },
    });
  });
});
