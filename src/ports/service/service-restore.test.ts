import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import {
  LaunchdServiceManager,
  restoring,
  serviceDefinition,
  type ServiceDefinition,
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

  /** why: `daemon install` as the command runs it, without the daemon's own part. */
  const changed = (
    { filesystem, launchd, manager }: Awaited<ReturnType<typeof mac>>,
    options: ServiceInstallOptions,
  ) =>
    restoring(manager, after, options, async () => {
      await manager.stage(after, options);
      for (const job of [`gui/501/${after.name}`, `system/${after.name}.u501`]) {
        await launchd.stopJob(job);
      }
      await manager.install(after, options);
      await manager.start(after);
      if (!(await filesystem.exists(`${HOME}/.simlock/daemon.sock`))) {
        throw new Error("The daemon answered nothing");
      }
    });

  it("brings back the Node and the copy of the launcher too, for a load and for a start that fail, whichever of the two copies of Simlock has a launcher", async () => {
    const { name } = before;
    const login = { label: "login", options: LOGIN, job: `gui/501/${name}` };
    const boot = { label: "boot", options: BOOT, job: `system/${name}.u501` };
    const ways = [
      { from: login, to: login },
      { from: login, to: boot },
      { from: boot, to: login },
      { from: boot, to: boot },
    ];
    const cases = [["old", "new"], ["old"], ["new"], []].flatMap((copies) =>
      ways.flatMap(({ from, to }) => [
        // why: a LaunchDaemon on the launcher stays loaded, so no load can fail.
        ...(from === boot && to === boot && copies.length === 2
          ? []
          : [{ copies, from, to, fault: "bootstrap" }]),
        { copies, from, to, fault: "answered nothing" },
      ]),
    );
    for (const { copies, fault, from, to } of cases) {
      const label = `${from.label} to ${to.label}, ${fault}, launcher in ${copies.join(" and ")}`;
      const host = await mac(copies);
      await host.manager.install(before, from.options);
      const files = await filesOf(host.filesystem);
      let tries = 0;
      host.launchd.onLoad = () => {
        tries += 1;
        host.launchd.refusesLoads = fault === "bootstrap" && tries === 1;
      };
      host.launchd.answers = async ({ ANDROID_HOME }) =>
        fault === "bootstrap" || ANDROID_HOME === "/sdk/old";

      const change = changed(host, to.options);
      await expect(change, label).rejects.toThrow(fault);
      await expect(change, label).rejects.not.toBeInstanceOf(ServiceLostError);
      expect(await filesOf(host.filesystem), label).toEqual(files);
      expect(host.launchd.environmentOf(from.job), label).toMatchObject({ PATH: "/old/bin" });
      expect(host.launchd.startedNodes.at(-1), label).toBe("/opt/old/node");
      expect(host.launchd.isLoaded((from === login ? boot : login).job), label).toBe(false);
    }
  });

  it("asks once for a password that is refused and touches nothing, also when the service was not loaded", async () => {
    const { launchd, manager } = await mac();
    await manager.install(before, BOOT);
    await launchd.run("sudo", ["-n", "/bin/launchctl", "bootout", `system/${before.name}.u501`]);
    await launchd.run("launchctl", ["print", `system/${before.name}.u501`]);
    launchd.approved = false;
    launchd.sudo = "refuses";
    const from = launchd.commands.length;
    const change = restoring(manager, after, undefined, () => manager.install(after, LOGIN));
    await expect(change).rejects.toThrow("incorrect password");
    expect(launchd.commands.slice(from).filter((line) => line === "sudo -v")).toHaveLength(1);
    expect(await manager.isAtBoot(before)).toBe(true);
  });

  it("says that the old service is there and does not run, and keeps its values for the next try, when launchd takes neither", async () => {
    const host = await mac();
    await host.manager.install(before, LOGIN);
    host.launchd.refusesLoads = true;
    const lost = await changed(host, LOGIN).catch((error: unknown) => error);
    expect(lost).toMatchObject({ remains: "not-loaded", name: "ServiceFailedError" });
    expect(String(lost)).toContain("is in place, but starting it failed too");
    expect(String(lost)).toMatch(/To install it again: simlock daemon install --at-login$/);
    expect(await host.manager.saved(before)).toMatchObject({
      command: "/opt/old/node",
      environment: { PATH: "/old/bin" },
    });
  });

  it("still says what failed first and that the service is lost when launchd answers nothing any more", async () => {
    const host = await mac();
    await host.manager.install(before, LOGIN);
    const run = host.launchd.run.bind(host.launchd);
    let hangs = false;
    host.launchd.run = async (command, args, options) => {
      hangs ||= args[0] === "bootstrap";
      return hangs ? { code: null, stdout: "", stderr: "" } : run(command, args, options);
    };
    const lost = await changed(host, LOGIN).catch((error: unknown) => error);
    expect(lost).toBeInstanceOf(ServiceLostError);
    expect(String(lost)).toMatch(/launchctl bootstrap .* did not finish within 10 s\. The service/);
  });

  it("says that the new worker still runs when neither root nor its own signal ends it, and starts no other beside a login worker that runs", async () => {
    const host = await mac([]);
    await host.manager.install(before, LOGIN);
    host.launchd.answers = async ({ ANDROID_HOME }) => {
      if (ANDROID_HOME === "/sdk/old") return true;
      host.launchd.approved = false;
      host.launchd.sudo = "refuses";
      host.launchd.stopTakes = Number.POSITIVE_INFINITY;
      return false;
    };
    const lost = await changed(host, BOOT).catch((error: unknown) => error);
    expect(lost).toMatchObject({ remains: "both" });
    expect(String(lost)).toContain(
      "u501.plist, and its worker still runs. It would start a second",
    );

    const starts = host.launchd.startedNodes.length;
    expect(await host.manager.state(before)).toMatchObject({ path: before.path });
    await host.manager.start(before);
    expect(host.launchd.commands.at(-1)).toBe(`launchctl kickstart gui/501/${before.name}`);
    expect(host.launchd.startedNodes).toHaveLength(starts);
  });

  it("starts a hung worker that ignores its signal with the old values, whoever starts it, and says what it waits for", async () => {
    const host = await mac();
    await host.manager.install(before, BOOT);
    host.launchd.answers = async ({ ANDROID_HOME }) => ANDROID_HOME === "/sdk/old";
    host.launchd.ignoresTerm = ({ ANDROID_HOME }) => ANDROID_HOME === "/sdk/new";
    const told: string[] = [];
    const change = changed(host, { ...BOOT, onWait: (line) => told.push(line) });
    await expect(change).rejects.toThrow("answered nothing");
    // why: the third start is launchd's own, after the launcher killed its Node and exited with 137.
    expect(host.launchd.startedNodes).toEqual(["/opt/old/node", "/opt/new/node", "/opt/old/node"]);
    expect(told).toEqual([`Waiting for ${before.name}.u501 to stop, for at most 330 s.`]);
  });

  it("leaves a worker alone that started again with the old values, starts one that is gone, and takes a job away whose file is gone", async () => {
    const job = `gui/501/${before.name}`;
    const failed = async (
      { launchd, manager }: Awaited<ReturnType<typeof mac>>,
      then: () => Promise<unknown>,
    ) => {
      const change = restoring(manager, after, LOGIN, async () => {
        await launchd.stopJob(job);
        await launchd.run("launchctl", ["print", job]);
        await then();
        throw new Error("No space");
      });
      await expect(change).rejects.toThrow("No space");
    };
    const other = await mac();
    await other.manager.install(before, LOGIN);
    await failed(other, () => other.manager.start(before));
    expect(other.launchd.startedNodes).toHaveLength(2);
    expect(other.launchd.commands.filter((line) => line.startsWith("kill "))).toEqual([]);

    const none = await mac();
    await none.manager.install(before, LOGIN);
    await failed(none, async () => undefined);
    expect(none.launchd.isRunning(job)).toBe(true);

    const first = await mac();
    await failed(first, async () => {
      await first.manager.install(after, LOGIN);
      await first.filesystem.rm(after.path);
    });
    expect(first.launchd.isLoaded(job)).toBe(false);
  });

  it("does not start the old service with values it could not put back, and says that it is overwritten", async () => {
    const job = `gui/501/${before.name}`;
    for (const to of [LOGIN, BOOT, undefined]) {
      const host = await mac();
      await host.manager.install(before, LOGIN);
      const change = restoring(host.manager, after, LOGIN, async () => {
        await (to === undefined ? host.manager.uninstall(after) : host.manager.install(after, to));
        const write = host.filesystem.writeFileAtomic.bind(host.filesystem);
        host.filesystem.writeFileAtomic = async (path, ...rest) => {
          if (path.endsWith("service.json")) throw new Error("No space");
          await write(path, ...rest);
        };
        throw new Error("The daemon answered nothing");
      });
      const lost = await change.catch((error: unknown) => error);
      expect(lost).toMatchObject({ remains: "new" });
      expect(String(lost)).toContain("is overwritten: putting the old one back failed too (No sp");
      expect(host.launchd.isRunning(job)).toBe(false);
    }
  });

  it("asks once for a password that Ctrl-C ended, and says that it was interrupted and not that it took too long", async () => {
    const { launchd, manager } = await mac();
    launchd.approved = false;
    launchd.ctrlC = (line) => line === "sudo -v";
    await expect(manager.prepare(after, "install", BOOT)).rejects.toThrow(
      "sudo -v was interrupted",
    );
    expect(launchd.commands.filter((line) => line === "sudo -v")).toHaveLength(1);
    launchd.ctrlC = () => false;
    launchd.sudo = "times-out";
    await expect(manager.prepare(after, "install", BOOT)).rejects.toThrow(
      "did not finish within 120 s",
    );
  });

  it("gives up on a step that something ends each time, after three tries", async () => {
    const { launchd, manager } = await mac();
    await manager.install(before, LOGIN);
    let tries = 0;
    launchd.run = async () => {
      tries += 1;
      return { code: null, signal: "SIGKILL", stdout: "", stderr: "" };
    };
    await expect(manager.uninstall(before)).rejects.toThrow("was interrupted");
    expect(tries).toBe(3);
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
  /** why: systemd as `man systemctl` states it: it runs the unit it loaded last, `--now` does nothing to a unit that is active, and one that is told to stop takes its time. */
  function fakeSystemd(filesystem: MemoryFilesystem, path: string) {
    const state = {
      enabled: false,
      loaded: undefined as string | undefined,
      /** why: the unit the process that runs was started from. */
      runs: undefined as string | undefined,
      stopping: 0,
      stopTakes: 0,
      refusals: 0,
      /** why: how many of the next answers to a question do not come, as when the user's bus is away. */
      silent: { "is-active": 0, "is-enabled": 0 },
      silentInStop: 0,
    };
    const start = async (): Promise<ProcessResult> => {
      state.runs ??= state.loaded;
      return ok();
    };
    const verbs: Record<string, (now: boolean) => ProcessResult | Promise<ProcessResult>> = {
      "is-enabled": () =>
        state.enabled ? ok("enabled\n") : { code: 1, stdout: "disabled\n", stderr: "" },
      "is-active": () => {
        if (state.stopping > 0) {
          state.stopping -= 1;
          if (state.stopping === 0) state.runs = undefined;
          return { code: 3, stdout: "deactivating\n", stderr: "" };
        }
        return state.runs === undefined
          ? { code: 3, stdout: "inactive\n", stderr: "" }
          : ok("active\n");
      },
      "daemon-reload": async () => {
        state.loaded = (await filesystem.exists(path))
          ? await filesystem.readFile(path)
          : undefined;
        return ok();
      },
      enable: (now) => {
        if (state.refusals > 0) {
          state.refusals -= 1;
          return no();
        }
        state.enabled = true;
        return now ? start() : ok();
      },
      disable: (now) => {
        state.enabled = false;
        if (now) state.runs = undefined;
        return ok();
      },
      start,
      stop: () => {
        state.stopping = state.stopTakes + 1;
        state.silent["is-active"] = state.silentInStop;
        return ok();
      },
    };
    const runner = runnerOf((_command, args) => {
      const run = verbs[args[1] ?? ""];
      if (run === undefined) throw new Error(`Unexpected: ${args.join(" ")}`);
      const verb = args[1];
      if ((verb === "is-active" || verb === "is-enabled") && state.silent[verb] > 0) {
        state.silent[verb] -= 1;
        return { code: 1, stdout: "", stderr: "Failed to connect to bus" };
      }
      return run(args.includes("--now"));
    });
    return { state, runner };
  }

  async function linux() {
    const [before, after] = [definitionOf("systemd", "old"), definitionOf("systemd", "new")];
    const filesystem = new MemoryFilesystem();
    const { runner, state } = fakeSystemd(filesystem, before.path);
    const clock = new SkippingClock();
    const manager = new SystemdServiceManager({ filesystem, runner, clock });
    const install = (definition: ServiceDefinition, then: () => void = () => undefined) =>
      restoring(manager, definition, undefined, async () => {
        await manager.install(definition);
        then();
      });
    return { after, before, clock, filesystem, install, manager, state };
  }

  const absent = (command: string, args: readonly string[]): boolean =>
    command === "cmd.exe" && args[2]?.includes("/fo csv") === true;

  const hangs = (): never => {
    throw new Error("The worker did not start");
  };

  it("on Linux ends a worker that runs with the new values, however long its stop takes, and starts the old unit", async () => {
    for (const { stopTakes, refusals } of [
      { stopTakes: 0, refusals: 0 },
      { stopTakes: 3_000, refusals: 0 },
      { stopTakes: 0, refusals: 1 },
    ]) {
      const { after, before, clock, filesystem, install, state } = await linux();
      await install(before);
      const text = await filesystem.readFile(before.path);
      state.runs = undefined;
      Object.assign(state, { stopTakes, refusals });
      const change = install(after, hangs);
      await expect(change).rejects.toThrow(refusals === 0 ? "did not start" : "enable --now");
      await expect(change).rejects.not.toBeInstanceOf(ServiceLostError);
      expect(await filesystem.readFile(before.path)).toBe(text);
      expect(state).toMatchObject({ enabled: true, runs: text });
      expect(clock.now()).toBeGreaterThanOrEqual(stopTakes * 100);
    }
  });

  it("on Linux takes a first unit away with its worker, and names what is left when systemd refuses the old one or never ends the new worker", async () => {
    const first = await linux();
    await expect(first.install(first.after, hangs)).rejects.toThrow("The worker did not start");
    expect(first.state).toMatchObject({ enabled: false, runs: undefined });
    expect(await first.manager.saved(first.after)).toBeUndefined();

    const refused = await linux();
    await refused.install(refused.before);
    refused.state.runs = undefined;
    refused.state.refusals = 2;
    const lost = await refused.install(refused.after).catch((error: unknown) => error);
    expect(lost).toMatchObject({ remains: "not-loaded" });
    expect(String(lost)).toMatch(/To install it again: simlock daemon install$/);

    const stuck = await linux();
    stuck.state.stopTakes = Number.POSITIVE_INFINITY;
    const stays = await stuck.install(stuck.after, hangs).catch((error: unknown) => error);
    expect(stays).toMatchObject({ remains: "new" });
    expect(String(stays)).toContain("did not stop within 330 s");
    expect(String(stays)).toMatch(/To take it away: simlock daemon uninstall$/);
  });

  it("on Linux changes nothing when systemd does not say whether the unit is enabled, and never takes that for disabled", async () => {
    const { after, before, filesystem, install, state } = await linux();
    await install(before);
    const text = await filesystem.readFile(before.path);
    const asBefore = { enabled: true, loaded: text, runs: text };

    state.silent["is-enabled"] = 1;
    await expect(install(after)).rejects.toThrow(/is-enabled \S+ failed: Failed to connect/);
    expect(await filesystem.readFile(before.path)).toBe(text);
    expect(state).toMatchObject(asBefore);
  });

  it("on Linux says that the new worker may still run when systemd does not say whether it does, and waits on when one answer of a stop is missing", async () => {
    const first = await linux();
    const stays = await first
      .install(first.after, () => {
        first.state.silent["is-active"] = 1;
        hangs();
      })
      .catch((error: unknown) => error);
    expect(stays).toBeInstanceOf(ServiceLostError);
    expect(String(stays)).toContain("The new service is still here");

    const { after, before, filesystem, install, state } = await linux();
    await install(before);
    const text = await filesystem.readFile(before.path);
    state.runs = undefined;
    Object.assign(state, { stopTakes: 5, silentInStop: 1 });
    const change = install(after, hangs);
    await expect(change).rejects.toThrow("The worker did not start");
    await expect(change).rejects.not.toBeInstanceOf(ServiceLostError);
    expect(state).toMatchObject({ enabled: true, runs: text });
  });

  it("on Linux keeps a unit disabled that was, and tells a unit that is gone from one that is overwritten", async () => {
    const disabled = await linux();
    await disabled.install(disabled.before);
    Object.assign(disabled.state, { enabled: false, runs: undefined });
    await expect(disabled.install(disabled.after, hangs)).rejects.toThrow("did not start");
    expect(disabled.state).toMatchObject({ enabled: false, runs: undefined });
    expect(await disabled.manager.saved(disabled.before)).toMatchObject({
      command: "/opt/old/node",
    });

    for (const [remains, removes] of [
      ["gone", true],
      ["new", false],
    ] as const) {
      const { after, before, filesystem, install, manager } = await linux();
      await install(before);
      const lost = await restoring(manager, after, undefined, async () => {
        await (removes ? manager.uninstall(after) : manager.install(after));
        filesystem.writeFileAtomic = async () => {
          throw new Error("No space");
        };
        throw new Error("The worker did not start");
      }).catch((error: unknown) => error);
      expect(lost).toMatchObject({ remains });
    }
  });

  it("registers the Windows task again as it was when the step after its change fails", async () => {
    const [before, after] = [
      definitionOf("task-scheduler", "old"),
      definitionOf("task-scheduler", "new"),
    ];
    const filesystem = new MemoryFilesystem();
    let task: string | undefined;
    let refused = false;
    const listed = () => (task === undefined ? '"\\Other","N/A"\r\n' : `"\\${after.name}"`);
    const queried = () => (task === undefined ? no() : ok(task));
    const manager = new TaskSchedulerServiceManager({
      filesystem,
      systemRoot: "C:\\Windows",
      runner: runnerOf(async (command, args) => {
        if (command === "whoami") return ok('"pc\\me","S-1-5"');
        if (absent(command, args)) return ok(listed());
        if (command === "cmd.exe") return queried();
        if (args[0] === "/create" && refused) return no();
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

    const kept = task;
    const lostWhen = async (then: () => void, removes = false): Promise<unknown> => {
      task = kept;
      refused = false;
      return restoring(manager, after, undefined, async () => {
        await (removes ? manager.uninstall(after) : manager.install(after));
        then();
        throw new Error("The worker did not start");
      }).catch((error: unknown) => error);
    };
    expect(await lostWhen(() => (refused = true))).toMatchObject({ remains: "new" });
    expect(await lostWhen(() => (refused = true), true)).toMatchObject({ remains: "gone" });
    // why: the task is back, and only the file it was read from cannot be removed.
    const undeletable = () => {
      filesystem.rm = async () => {
        throw new Error("EBUSY");
      };
    };
    expect(await lostWhen(undeletable)).toMatchObject({ remains: "not-loaded" });
  });

  it("on Windows refuses a change before it starts when nobody can tell whether a task is there, and never deletes that task", async () => {
    const after = definitionOf("task-scheduler", "new");
    const lists = [
      { list: no(), clear: false },
      { list: ok(`"${after.path}","N/A","Ready"\r\n`), clear: false },
      { list: ok('"\\Andere","N/A","Bereit"\r\n'), clear: true },
    ];
    for (const { clear, list } of lists) {
      const calls: string[] = [];
      const manager = new TaskSchedulerServiceManager({
        filesystem: new MemoryFilesystem(),
        runner: runnerOf((command, args) => {
          calls.push([command, ...args].join(" "));
          return absent(command, args) ? list : no("FEHLER: Zugriff verweigert");
        }),
      });
      let changed = false;
      const change = restoring(manager, after, undefined, async () => {
        changed = true;
        throw new Error("The worker did not start");
      });
      await expect(change).rejects.toThrow(clear ? "did not start" : "Zugriff verweigert");
      expect(changed).toBe(clear);
      expect(calls.filter((call) => call.startsWith("schtasks"))).toEqual([]);
    }
  });

  it("puts nothing back after a refusal that came before the change, so what another command did stays", async () => {
    const { after, before, install, manager } = await linux();
    await install(before);
    const refused = restoring(
      manager,
      after,
      undefined,
      async () => undefined,
      async () => {
        await manager.install(after);
        throw new Error("It holds a lease");
      },
    );
    await expect(refused).rejects.toThrow("It holds a lease");
    expect(await manager.saved(after)).toMatchObject({ command: "/opt/new/node" });
  });
});
