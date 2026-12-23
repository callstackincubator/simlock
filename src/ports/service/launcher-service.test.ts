import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../filesystem/index.js";
import {
  LaunchdServiceManager,
  serviceDefinition,
  type ServiceDefinition,
} from "./service-manager.js";
import { restoring } from "./service-restore.js";
import { FakeLaunchd, parsePlist, SkippingClock } from "./test-launchd.js";

const home = "/Users/me";
const root = `${home}/.simlock`;
const account = { user: "me", home };
const oldNode = "/opt/node-26.13.0/bin/node";
const newNode = "/opt/node-26.15.1/bin/node";
const packageRoot = "/opt/simlock";
const bootName = "com.callstack.simlock.worker.u501";
const bootPath = `/Library/LaunchDaemons/${bootName}.plist`;
const folder = `${root}/service`;
const program = `${folder}/Simlock.app/Contents/MacOS/simlock-daemon`;
const socket = `${root}/daemon.sock`;

function definitionFor(
  nodePath = oldNode,
  options: { readonly role?: "worker" | "gateway"; readonly packageRoot?: string } = {},
): ServiceDefinition {
  const { role = "worker" } = options;
  return serviceDefinition({
    role,
    root,
    dataDirectory: role === "gateway" ? `${root}/gateway` : root,
    home,
    nodePath,
    mainPath: `${options.packageRoot ?? packageRoot}/dist/daemon/main.js`,
    env: { PATH: "/usr/bin", ANDROID_HOME: "/sdk", SIMLOCK_ADMIN_TOKEN: "secret" },
  });
}

async function put(filesystem: MemoryFilesystem, path: string, contents = ""): Promise<void> {
  await filesystem.mkdirp(dirname(path));
  await filesystem.writeFileAtomic(path, contents);
}

async function putApp(filesystem: MemoryFilesystem, at: string, release: string): Promise<void> {
  const contents = `${at}/dist/bin/Simlock.app/Contents`;
  await put(filesystem, `${contents}/Info.plist`, `info ${release}`);
  await put(filesystem, `${contents}/MacOS/simlock-daemon`, `program ${release}`);
  await put(filesystem, `${contents}/_CodeSignature/CodeResources`, `seal ${release}`);
}

async function mac(options: { readonly launcher?: false } = {}) {
  const filesystem = new MemoryFilesystem();
  for (const path of [oldNode, newNode, `${packageRoot}/dist/daemon/main.js`]) {
    await put(filesystem, path);
  }
  if (options.launcher !== false) await putApp(filesystem, packageRoot, "one");
  const launchd = new FakeLaunchd(filesystem);
  launchd.nodeVersions.set(oldNode, "26.13.0");
  launchd.nodeVersions.set(newNode, "26.15.1");
  const clock = new SkippingClock();
  const manager = new LaunchdServiceManager({ runner: launchd, filesystem, uid: 501, clock });
  return { filesystem, launchd, clock, manager };
}

type Mac = Awaited<ReturnType<typeof mac>>;

/** why: `daemon install` as the command runs it: ask, stop the daemon, change the service, start. */
async function daemonInstall(
  { manager, launchd }: Mac,
  definition: ServiceDefinition,
  atBoot: boolean,
): Promise<readonly string[]> {
  const before = launchd.commands.length;
  const options = atBoot ? { atBoot: account } : {};
  await manager.prepare(definition, "install", options);
  await manager.stage(definition, options);
  await launchd.stopJob(atBoot ? `system/${bootName}` : `gui/501/${definition.name}`);
  await manager.install(definition, options);
  await manager.start(definition);
  return launchd.commands.slice(before);
}

const readServiceJson = async (filesystem: MemoryFilesystem, at = folder): Promise<unknown> =>
  JSON.parse(await filesystem.readFile(`${at}/service.json`));

// why: `sudo` and a service manager are outside every command's own test, and the paths here are macOS paths.
describe.skipIf(process.platform === "win32")(
  "a macOS service that starts through simlock-daemon (ADR 0138)",
  () => {
    it("a login install of a worker and of a gateway writes a plist that names the launcher and not Node, links it to Simlock.app and outlives the launcher's own stop limit, and a service.json of mode 0600 that names Node", async () => {
      for (const role of ["worker", "gateway"] as const) {
        const host = await mac();
        const definition = definitionFor(oldNode, { role });
        const at = role === "gateway" ? `${root}/gateway/service` : folder;
        await daemonInstall(host, definition, false);

        const plist = parsePlist(await host.filesystem.readFile(definition.path)) as Record<
          string,
          unknown
        >;
        expect(plist, role).toEqual({
          Label: definition.name,
          AssociatedBundleIdentifiers: "dev.simlock.daemon",
          ProgramArguments: [`${at}/Simlock.app/Contents/MacOS/simlock-daemon`],
          RunAtLoad: true,
          KeepAlive: { SuccessfulExit: false },
          AbandonProcessGroup: true,
          ExitTimeOut: 330,
          ProcessType: "Interactive",
          StandardOutPath: definition.logPath,
          StandardErrorPath: definition.logPath,
        });
        expect(await readServiceJson(host.filesystem, at), role).toEqual({
          node: oldNode,
          main: `${packageRoot}/dist/daemon/main.js`,
          args: role === "gateway" ? ["--gateway"] : [],
          environment: { SIMLOCK_HOME: root, PATH: "/usr/bin", ANDROID_HOME: "/sdk" },
          stopLimitMs: 300_000,
        });
        expect((await host.filesystem.stat(`${at}/service.json`)).mode, role).toBe(0o600);
        expect(await host.filesystem.readFile(`${at}/Simlock.app/Contents/Info.plist`), role).toBe(
          "info one",
        );
        expect(await host.filesystem.readdir(at), `${role}: nothing staged is left`).toHaveLength(
          2,
        );
        const registered = host.launchd.commands.findIndex((command) =>
          command.endsWith(`/lsregister -f ${at}/Simlock.app`),
        );
        expect(registered, `${role}: registered`).not.toBe(-1);
        expect(registered, `${role}: before the job is loaded`).toBeLessThan(
          host.launchd.commands.findIndex((command) => command.startsWith("launchctl bootstrap")),
        );
        expect(host.launchd.startedNodes, role).toEqual([oldNode]);
      }
    });

    it("after a Node upgrade daemon install moves a boot service to the new Node without sudo, and nothing root runs names a file the user can write", async () => {
      const host = await mac();
      host.launchd.approved = false;
      const first = await daemonInstall(host, definitionFor(oldNode), true);
      expect(first).toContain("sudo -v");
      const plist = await host.filesystem.readFile(bootPath);
      expect(parsePlist(plist)).toMatchObject({
        UserName: "me",
        GroupName: "staff",
        ProgramArguments: [program],
        AssociatedBundleIdentifiers: "dev.simlock.daemon",
        EnvironmentVariables: { HOME: home, USER: "me" },
      });
      for (const command of first.filter((line) => line.startsWith("sudo -n"))) {
        expect(command).toMatch(/^sudo -n \/(usr\/)?bin\/\w+( |$)/);
        expect(command).not.toContain(home);
      }
      expect(await host.manager.nodeVersion(definitionFor(newNode))).toBe("26.13.0");

      host.launchd.stopTakes = 3;
      const upgrade = await daemonInstall(host, definitionFor(newNode), true);

      expect(upgrade.filter((command) => command.startsWith("sudo"))).toEqual([]);
      expect(await host.filesystem.readFile(bootPath)).toBe(plist);
      expect(host.launchd.startedNodes).toEqual([oldNode, newNode]);
      expect(await host.manager.isAtBoot(definitionFor(newNode))).toBe(true);
      expect(await host.manager.nodeVersion(definitionFor(newNode))).toBe("26.15.1");
      expect(host.launchd.commands).not.toContain(`${program} --version`);
    });

    it("a package without the launcher installs the plist that names Node, and removes the launcher an earlier install left", async () => {
      for (const atBoot of [false, true]) {
        const host = await mac();
        await daemonInstall(host, definitionFor(), atBoot);
        await host.filesystem.rm(`${packageRoot}/dist/bin`);

        await daemonInstall(host, definitionFor(newNode), atBoot);

        const path = atBoot ? bootPath : definitionFor().path;
        expect(parsePlist(await host.filesystem.readFile(path))).toMatchObject({
          ProgramArguments: ["/usr/bin/env", newNode, `${packageRoot}/dist/daemon/main.js`],
          ExitTimeOut: 300,
        });
        expect(await host.filesystem.exists(folder)).toBe(false);
        expect(host.launchd.startedNodes).toEqual([oldNode, newNode]);
      }
    });

    it("a service of an older Simlock keeps its plist and starts through a new package, until daemon install moves it to the launcher", async () => {
      const host = await mac({ launcher: false });
      const definition = definitionFor();
      await daemonInstall(host, definition, false);
      const plist = await host.filesystem.readFile(definition.path);
      await putApp(host.filesystem, packageRoot, "one");

      expect(await host.manager.state(definition)).toEqual({
        state: "installed",
        path: definition.path,
      });
      await host.launchd.stopJob(`gui/501/${definition.name}`);
      await host.manager.start(definition);
      expect(host.launchd.startedNodes).toEqual([oldNode, oldNode]);
      expect(await host.filesystem.readFile(definition.path)).toBe(plist);
      expect(await host.filesystem.exists(folder)).toBe(false);

      await daemonInstall(host, definition, false);
      expect(parsePlist(await host.filesystem.readFile(definition.path))).toMatchObject({
        ProgramArguments: [program],
      });
    });

    it("a start asked for while the last daemon ends waits for its process and then starts one; beside a daemon that serves it starts none; a process that neither ends nor serves fails the start at 20 s", async () => {
      const host = await mac();
      const definition = definitionFor();
      const target = `gui/501/${definition.name}`;
      await daemonInstall(host, definition, false);
      expect(host.launchd.startedNodes).toHaveLength(1);

      host.launchd.stopTakes = 5;
      await host.launchd.stopJob(target);
      await host.manager.start(definition);
      expect(host.launchd.isRunning(target)).toBe(true);
      expect(host.launchd.startedNodes).toHaveLength(2);

      await host.manager.start(definition);
      expect(host.launchd.startedNodes).toHaveLength(2);

      await host.filesystem.rm(socket);
      const from = host.clock.now();
      await expect(host.manager.start(definition)).rejects.toThrow(
        `${target} still runs (pid 101) and answered nothing for 20 s`,
      );
      expect(host.clock.now() - from).toBe(20_000);
    });

    it("a start replaces the app copy when the service's own package holds another one, leaves it to another checkout's command, and starts when the copy cannot be replaced", async () => {
      const host = await mac();
      const definition = definitionFor();
      await daemonInstall(host, definition, false);
      const started = async (by = definition) => {
        await host.launchd.stopJob(`gui/501/${definition.name}`);
        await host.manager.start(by);
        return host.filesystem.readFile(program);
      };
      const registrations = () =>
        host.launchd.commands.filter((command) => command.includes("lsregister -f")).length;

      await putApp(host.filesystem, "/work/simlock", "checkout");
      expect(await started(definitionFor(oldNode, { packageRoot: "/work/simlock" }))).toBe(
        "program one",
      );
      expect(registrations()).toBe(1);

      await putApp(host.filesystem, packageRoot, "two");
      await host.filesystem.rm(`${packageRoot}/dist/bin/Simlock.app/Contents/_CodeSignature`);
      expect(await started()).toBe("program two");
      expect(registrations()).toBe(2);
      const contents = join(folder, "Simlock.app", "Contents");
      expect(await host.filesystem.readFile(join(contents, "Info.plist"))).toBe("info two");
      expect(await host.filesystem.exists(join(contents, "_CodeSignature", "CodeResources"))).toBe(
        false,
      );
      expect(await readServiceJson(host.filesystem)).toMatchObject({ node: oldNode });

      await putApp(host.filesystem, packageRoot, "three");
      const copyFile = host.filesystem.copyFile.bind(host.filesystem);
      host.filesystem.copyFile = () => Promise.reject(new Error("ENOSPC"));
      expect(await started()).toBe("program two");
      host.filesystem.copyFile = copyFile;
      expect(await started()).toBe("program three");
      expect(host.launchd.startedNodes).toHaveLength(5);
    });

    it("state counts a service as broken when its app, its service.json, the Node or the script that names is gone, or when the launcher would refuse service.json, for a login and a boot service", async () => {
      const main = `${packageRoot}/dist/daemon/main.js`;
      const serviceFile = `${folder}/service.json`;
      const valid = {
        node: oldNode,
        main,
        args: [],
        environment: {},
        stopLimitMs: 300_000,
      };
      const refused = [
        "{",
        ...[
          { node: "node" },
          { main: undefined },
          { args: [1] },
          { environment: { PATH: 1 } },
          { stopLimitMs: 0 },
          { stopLimitMs: 2 ** 32 },
        ].map((change) => JSON.stringify({ ...valid, ...change })),
      ];
      const kinds = [
        { atBoot: false, expected: { path: definitionFor().path } },
        { atBoot: true, expected: { path: bootPath, name: bootName, atBoot: true } },
      ];
      for (const { atBoot, expected } of kinds) {
        const installed = async () => {
          const host = await mac();
          await daemonInstall(host, definitionFor(), atBoot);
          await put(host.filesystem, serviceFile, JSON.stringify(valid));
          expect(await host.manager.state(definitionFor())).toEqual({
            state: "installed",
            ...expected,
          });
          return host;
        };
        for (const gone of [program, oldNode, main, serviceFile]) {
          const host = await installed();
          await host.filesystem.rm(gone);
          expect(await host.manager.state(definitionFor()), gone).toEqual({
            state: "broken",
            missing: [gone],
            ...expected,
          });
        }
        for (const contents of refused) {
          const host = await installed();
          await put(host.filesystem, serviceFile, contents);
          expect(await host.manager.state(definitionFor()), contents).toEqual({
            state: "broken",
            missing: [serviceFile],
            ...expected,
          });
          expect(await host.manager.nodeVersion(definitionFor()), contents).toBeUndefined();
        }
      }
    });

    it("an uninstall of either kind removes the app copy and service.json once the launcher has ended, and takes the app out of Launch Services first", async () => {
      for (const atBoot of [false, true]) {
        const host = await mac();
        const definition = definitionFor();
        const target = atBoot ? `system/${bootName}` : `gui/501/${definition.name}`;
        await daemonInstall(host, definition, atBoot);
        host.launchd.stopTakes = 3;
        const runningAtRemoval: boolean[] = [];
        const rm = host.filesystem.rm.bind(host.filesystem);
        host.filesystem.rm = async (path) => {
          if (path === folder) runningAtRemoval.push(host.launchd.isRunning(target));
          await rm(path);
        };

        await host.manager.uninstall(definition);

        expect(runningAtRemoval, target).toEqual([false]);
        expect(await host.filesystem.exists(folder), target).toBe(false);
        expect(host.launchd.commands.at(-1), target).toMatch(/lsregister -u .*\/Simlock\.app$/);
        expect(await host.manager.state(definition), target).toEqual({ state: "not-installed" });
      }
    });

    it("a change of kind keeps one service, on the Node that ran the last install", async () => {
      const host = await mac();
      const definition = definitionFor();
      await daemonInstall(host, definition, false);
      await daemonInstall(host, definitionFor(newNode), true);
      expect(await host.filesystem.exists(definition.path)).toBe(false);
      expect(host.launchd.isRunning(`gui/501/${definition.name}`)).toBe(false);

      await daemonInstall(host, definition, false);
      expect(await host.filesystem.exists(bootPath)).toBe(false);
      expect(host.launchd.isRunning(`system/${bootName}`)).toBe(false);
      expect(host.launchd.isRunning(`gui/501/${definition.name}`)).toBe(true);
      expect(host.launchd.startedNodes).toEqual([oldNode, newNode, oldNode]);
    });

    it("a boot service that a command starts in the middle of a Node upgrade starts on the new Node", async () => {
      const host = await mac();
      await daemonInstall(host, definitionFor(oldNode), true);
      const definition = definitionFor(newNode);
      const options = { atBoot: account };

      await host.manager.stage(definition, options);
      await host.launchd.stopJob(`system/${bootName}`);
      await host.manager.start(definition);
      await host.manager.install(definition, options);

      expect(host.launchd.startedNodes).toEqual([oldNode, newNode]);
    });

    it("a disk that is full while the launcher is written leaves the service of the other kind as it was", async () => {
      for (const atBoot of [true, false]) {
        const host = await mac();
        const definition = definitionFor();
        const plistPath = atBoot ? bootPath : definition.path;
        await daemonInstall(host, definition, atBoot);
        const plist = await host.filesystem.readFile(plistPath);
        const write = host.filesystem.writeFileAtomic.bind(host.filesystem);
        host.filesystem.writeFileAtomic = async (path, ...rest) => {
          if (path === `${folder}/service.json`) throw new Error("ENOSPC: no space left on device");
          await write(path, ...rest);
        };

        await expect(daemonInstall(host, definitionFor(newNode), !atBoot)).rejects.toThrow(
          "ENOSPC",
        );

        expect(await host.filesystem.readFile(plistPath)).toBe(plist);
        expect(await host.manager.state(definition)).toMatchObject({ state: "installed" });
        expect(await host.manager.nodeVersion(definition)).toBe("26.13.0");
      }
    });

    it("an install that launchd refuses to load leaves neither a plist nor the launcher's folder", async () => {
      for (const atBoot of [false, true]) {
        const host = await mac();
        host.launchd.refusesLoads = true;

        const install = () => daemonInstall(host, definitionFor(), atBoot);
        await expect(restoring(host.manager, definitionFor(), undefined, install)).rejects.toThrow(
          "bootstrap",
        );

        expect(await host.manager.state(definitionFor())).toEqual({ state: "not-installed" });
        expect(await host.filesystem.exists(folder)).toBe(false);
      }
    });

    it("an install whose old job launchd will not let go is SERVICE_FAILED and keeps the plist", async () => {
      const host = await mac();
      const definition = definitionFor();
      await daemonInstall(host, definition, false);
      const plist = await host.filesystem.readFile(definition.path);
      host.launchd.stopTakes = Number.POSITIVE_INFINITY;
      await host.launchd.stopJob(`gui/501/${definition.name}`);

      await expect(host.manager.install(definitionFor(newNode))).rejects.toThrow(
        `${definition.name} did not stop within 330 s`,
      );
      expect(await host.filesystem.readFile(definition.path)).toBe(plist);
    });
  },
);
