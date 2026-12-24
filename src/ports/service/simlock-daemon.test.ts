import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { NodeFilesystem } from "../filesystem/index.js";
import { LaunchdServiceManager, serviceDefinition } from "./service-manager.js";
import { FakeLaunchd, parsePlist, SkippingClock } from "./test-launchd.js";

const SOURCES = join(import.meta.dirname, "launcher");
// why: `xcode-select -p` answers without the install dialog that `xcrun` opens on a Mac with no tools.
const hasSwift =
  process.platform === "darwin" &&
  spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status === 0;
// why: a stop limit no test waits out; a test that wants the limit reached passes a short one.
const LONG_MS = 300_000;

// why: stands for the daemon. It says what it was given, then stops with code 7 once the test sends SIGUSR2, so a slow stop lasts exactly as long as the test wants. `quick` needs no SIGUSR2 and `hung` ignores every request to stop.
const STAND_IN = `
const fs = require("node:fs");
const net = require("node:net");
const say = (...words) => fs.writeSync(1, "node " + process.pid + " " + words.join(" ") + "\\n");
const mode = process.env.STAND_IN_MODE;
const pipe = Number(process.env.SIMLOCK_LAUNCHER_FD);
const leaked = [];
for (let fd = 3; fd < 64; fd++) {
  try {
    if (fd !== pipe && process.argv.slice(3).includes(String(fs.fstatSync(fd).ino))) leaked.push(fd);
  } catch {}
}
let stopping = false;
const stop = (why) => {
  say("asked", why);
  stopping = true;
  if (mode === "quick") process.exit(7);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGUSR2", () => stopping && mode !== "hung" && process.exit(7));
new net.Socket({ fd: pipe, readable: true, writable: false }).on("end", () => stop("pipe")).resume();
setInterval(() => {}, 1000);
try { fs.writeSync(2, "on stderr\\n"); } catch {}
say("ready", JSON.stringify({ argument: process.argv[2], path: process.env.PATH, home: process.env.SIMLOCK_HOME, leaked }));
`;

let build = "";
let app = "";
const folders: string[] = [];

beforeAll(() => {
  if (!hasSwift) return;
  build = mkdtempSync(join(tmpdir(), "simlock-launcher-build-"));
  app = join(build, "Simlock.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  copyFileSync(join(SOURCES, "Info.plist"), join(app, "Contents", "Info.plist"));
  const program = join(app, "Contents", "MacOS", "simlock-daemon");
  const compiled = spawnSync(
    "xcrun",
    ["swiftc", "-O", "-module-name", "SimlockDaemon", join(SOURCES, "main.swift"), "-o", program],
    { encoding: "utf8" },
  );
  if (compiled.status !== 0) throw new Error(`simlock-daemon did not build: ${compiled.stderr}`);
}, 120_000);

afterAll(() => {
  for (const folder of [build, ...folders]) {
    if (folder !== "") rmSync(folder, { force: true, recursive: true });
  }
});

/** why: every line the launcher and its Node print, in order, so a test waits for the event itself and sees anything unexpected that came before it. */
class Launcher {
  readonly pid: number;
  readonly exited: Promise<number | null>;
  readonly #lines: string[] = [];
  readonly #waiting: ((line: string) => void)[] = [];

  constructor(readonly child: ChildProcess) {
    this.pid = child.pid ?? 0;
    this.exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    for (const stream of [child.stdout, child.stderr]) {
      if (stream === null) continue;
      createInterface({ input: stream }).on("line", (line) => {
        if (line === "on stderr") return;
        const waiter = this.#waiting.shift();
        if (waiter === undefined) this.#lines.push(line);
        else waiter(line);
      });
    }
  }

  next(): Promise<string> {
    const line = this.#lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  unread(): readonly string[] {
    return this.#lines;
  }

  async ready(): Promise<number> {
    const line = await this.next();
    expect(line).toMatch(/^node \d+ ready /);
    return Number(line.split(" ")[1]);
  }
}

interface Service {
  readonly folder: string;
  readonly file: string;
  readonly recordFile: string;
  write(changes?: Record<string, unknown>, mode?: "quick" | "slow" | "hung"): void;
  start(extra?: {
    readonly args?: readonly string[];
    readonly descriptor?: number;
    readonly stderr?: number;
  }): Launcher;
}

function service(): Service {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "simlock-launcher-")));
  folders.push(folder);
  onTestFinished(() => {
    spawnSync("pkill", ["-9", "-f", folder]);
  });
  cpSync(app, join(folder, "Simlock.app"), { recursive: true });
  writeFileSync(join(folder, "main.js"), STAND_IN);
  const file = join(folder, "service.json");
  return {
    folder,
    file,
    recordFile: join(folder, "service-node.pid"),
    write(changes = {}, mode = "quick") {
      const contents = {
        node: process.execPath,
        main: join(folder, "main.js"),
        args: ["--gateway"],
        environment: { SIMLOCK_HOME: folder, STAND_IN_MODE: mode },
        stopLimitMs: LONG_MS,
        ...changes,
      };
      rmSync(file, { force: true });
      writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
    },
    start({ args = [], descriptor, stderr } = {}) {
      const program = join(folder, "Simlock.app", "Contents", "MacOS", "simlock-daemon");
      const inherited = descriptor === undefined ? [] : [descriptor];
      return new Launcher(
        spawn(program, args, { stdio: ["ignore", "pipe", stderr ?? "pipe", ...inherited] }),
      );
    },
  };
}

function ps(field: string, pid: number): string {
  return spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
}

function nodesOf({ folder }: Service): number[] {
  const found = spawnSync("pgrep", ["-f", `${folder}/main.js`], { encoding: "utf8" });
  return found.stdout.split("\n").filter(Boolean).map(Number);
}

describe.skipIf(process.platform !== "darwin" || !hasSwift)(
  "simlock-daemon, the program a macOS service runs (ADR 0138)",
  () => {
    it("runs the named Node as its child with the file's arguments and variables and no descriptor but the pipe, passes SIGTERM on, waits for a slow stop and ends with Node's exit code", async () => {
      const worker = service();
      const marker = openSync(join(worker.folder, "marker"), "w");
      onTestFinished(() => closeSync(marker));
      writeFileSync(worker.recordFile, "");
      const inodes = [join(worker.folder, "marker"), worker.recordFile].map((path) =>
        String(statSync(path).ino),
      );
      worker.write({ args: ["--gateway", ...inodes] }, "slow");
      const launcher = worker.start({ descriptor: marker });
      const line = await launcher.next();
      const node = Number(line.split(" ")[1]);

      expect(JSON.parse(line.slice(line.indexOf("{")))).toEqual({
        argument: "--gateway",
        path: process.env["PATH"],
        home: worker.folder,
        leaked: [],
      });
      expect(basename(ps("comm", launcher.pid))).toBe("simlock-daemon");
      expect(basename(ps("comm", node))).toBe("node");
      expect(ps("ppid", node)).toBe(String(launcher.pid));

      launcher.child.kill("SIGTERM");
      expect(await launcher.next()).toBe(`node ${String(node)} asked SIGTERM`);
      expect(ps("ppid", node)).toBe(String(launcher.pid));
      process.kill(node, "SIGUSR2");
      expect(await launcher.exited).toBe(7);
      expect(nodesOf(worker)).toEqual([]);
    });

    it("starts from the plist, the app copy and the service.json that daemon install wrote, for a worker and a gateway", async () => {
      for (const role of ["worker", "gateway"] as const) {
        const { folder: home } = service();
        const dist = join(home, "package", "dist");
        cpSync(app, join(dist, "bin", "Simlock.app"), { recursive: true });
        mkdirSync(join(dist, "daemon"));
        writeFileSync(join(dist, "daemon", "main.js"), STAND_IN);
        const root = join(home, ".simlock");
        const definition = serviceDefinition({
          role,
          root,
          dataDirectory: role === "gateway" ? join(root, "gateway") : root,
          home,
          nodePath: process.execPath,
          mainPath: join(dist, "daemon", "main.js"),
          env: { PATH: "/usr/bin:/odd path" },
        });
        const filesystem = new NodeFilesystem();
        await new LaunchdServiceManager({
          runner: new FakeLaunchd(filesystem),
          filesystem,
          uid: 501,
          clock: new SkippingClock(),
        }).install(definition);

        const plist = parsePlist(readFileSync(definition.path, "utf8")) as {
          ProgramArguments: string[];
        };
        const [program = "", ...args] = plist.ProgramArguments;
        const launcher = new Launcher(spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] }));
        const line = await launcher.next();

        expect(JSON.parse(line.slice(line.indexOf("{"))), role).toEqual({
          ...(role === "gateway" ? { argument: "--gateway" } : {}),
          path: "/usr/bin:/odd path",
          home: root,
          leaked: [],
        });
        expect(statSync(program).mode & 0o777, role).toBe(
          statSync(join(app, "Contents", "MacOS", "simlock-daemon")).mode & 0o777,
        );
      }
    });

    it("ends with 128 and the signal's number when Node is killed, and when Node is still there at the stop limit after a SIGTERM", async () => {
      const worker = service();
      worker.write();
      const killed = worker.start();
      process.kill(await killed.ready(), "SIGKILL");
      expect(await killed.exited).toBe(137);

      worker.write({ stopLimitMs: 50 }, "hung");
      const hung = worker.start();
      const node = await hung.ready();
      hung.child.kill("SIGTERM");
      expect(await hung.exited).toBe(137);
      expect(ps("pid", node)).toBe("");
    });

    it("starts no Node, ends with 1 and names what is wrong and `simlock daemon install` when Node, the script or the service file is gone or cannot be used", async () => {
      const worker = service();
      const file = worker.file;
      const invalid = `${file} is not a valid service file`;
      const cases: readonly (readonly [string, () => void, string])[] = [
        ["Node is gone", () => worker.write({ node: "/gone/bin/node" }), "/gone/bin/node"],
        ["Node is no program", () => worker.write({ node: "/etc/hosts" }), "/etc/hosts"],
        ["the script is gone", () => worker.write({ main: "/gone/main.js" }), "/gone/main.js"],
        ["a relative Node", () => worker.write({ node: "node" }), invalid],
        ["no stop limit", () => worker.write({ stopLimitMs: undefined }), invalid],
        ["a stop limit of 0", () => worker.write({ stopLimitMs: 0 }), invalid],
        ["not JSON", () => writeFileSync(file, "{"), invalid],
        ["unreadable", () => chmodSync(file, 0o000), `cannot read ${file}`],
        ["missing", () => rmSync(file), `cannot read ${file}`],
      ];
      worker.write();
      const valid = worker.start();
      await valid.ready();
      valid.child.kill("SIGTERM");
      expect(await valid.exited).toBe(7);

      for (const [name, change, said] of cases) {
        worker.write();
        change();
        const launcher = worker.start();
        const line = await launcher.next();
        expect(line, name).toContain(said);
        expect(line, name).toContain(
          "Run `simlock daemon install` (`simlock --gateway daemon install` for a gateway)",
        );
        expect(await launcher.exited, name).toBe(1);
      }
      const withArgument = worker.start({ args: ["--help"] });
      expect(await withArgument.next()).toContain("takes no arguments");
      expect(await withArgument.exited).toBe(1);
    });

    it("closes the pipe when it is killed, and the next launcher waits for that Node to stop before it starts its own", async () => {
      const worker = service();
      worker.write({}, "slow");
      const first = worker.start();
      const firstNode = await first.ready();
      first.child.kill("SIGKILL");
      expect(await first.next()).toBe(`node ${String(firstNode)} asked pipe`);

      const second = worker.start();
      expect(await second.next()).toContain(
        `waiting for the previous Node (pid ${String(firstNode)})`,
      );
      expect(nodesOf(worker)).toEqual([firstNode]);
      process.kill(firstNode, "SIGUSR2");
      const secondNode = await second.ready();
      expect(nodesOf(worker)).toEqual([secondNode]);
      expect(statSync(worker.recordFile).mode & 0o777).toBe(0o600);
    });

    it("kills a hung Node of a killed launcher at the stop limit, then starts its own", async () => {
      const worker = service();
      worker.write({ stopLimitMs: 50 }, "hung");
      const first = worker.start();
      const firstNode = await first.ready();
      first.child.kill("SIGKILL");
      await first.exited;

      const second = worker.start();
      expect(await second.next()).toContain("waiting for the previous Node");
      expect(await second.next()).toContain("killing it");
      const secondNode = await second.ready();
      expect(secondNode).not.toBe(firstNode);
      expect(nodesOf(worker)).toEqual([secondNode]);
    });

    it("still kills a hung Node, its own and a killed launcher's, when nothing can be written to its log", async () => {
      const worker = service();
      const log = join(worker.folder, "log");
      writeFileSync(log, "");
      const unwritable = openSync(log, "r");
      onTestFinished(() => closeSync(unwritable));
      worker.write({ stopLimitMs: 50 }, "hung");
      const first = worker.start({ stderr: unwritable });
      const firstNode = await first.ready();
      first.child.kill("SIGKILL");
      await first.exited;

      const second = worker.start({ stderr: unwritable });
      expect(await first.next()).toBe(`node ${String(firstNode)} asked pipe`);
      const secondNode = await second.ready();
      expect(secondNode).not.toBe(firstNode);
      expect(nodesOf(worker)).toEqual([secondNode]);
      second.child.kill("SIGTERM");
      expect(await second.exited).toBe(137);
      expect(nodesOf(worker)).toEqual([]);
    });

    it("passes only the first SIGTERM on, so asking twice does not end a Node that is stopping", async () => {
      const worker = service();
      worker.write({}, "slow");
      const launcher = worker.start();
      const node = await launcher.ready();
      launcher.child.kill("SIGTERM");
      expect(await launcher.next()).toBe(`node ${String(node)} asked SIGTERM`);
      launcher.child.kill("SIGTERM");
      // why: launcher and Node each handle one signal at a time, so a SIGTERM passed on would print before Node ends.
      await vi.waitFor(() => expect(ps("pending", launcher.pid)).toMatch(/^0+$/));
      process.kill(node, "SIGUSR2");
      expect(await launcher.exited).toBe(7);
      expect(launcher.unread()).toEqual([]);
    });

    it("refuses a symbolic link in place of its pid file and leaves the link's target as it was", async () => {
      const worker = service();
      worker.write();
      const target = join(worker.folder, "target");
      writeFileSync(target, "kept");
      symlinkSync(target, worker.recordFile);
      const launcher = worker.start();
      expect(await launcher.next()).toContain(`cannot open ${worker.recordFile}`);
      expect(await launcher.exited).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("kept");
    });

    it("leaves alone a process that was given the pid of an earlier Node", async () => {
      const worker = service();
      worker.write({ stopLimitMs: 50 });
      const first = worker.start();
      process.kill(await first.ready(), "SIGKILL");
      await first.exited;
      const bystander = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
      onTestFinished(() => void bystander.kill("SIGKILL"));
      const [, startTime] = readFileSync(worker.recordFile, "utf8").trim().split(" ");
      writeFileSync(worker.recordFile, `${String(bystander.pid)} ${String(startTime)}\n`);

      await worker.start().ready();
      expect(ps("comm", bystander.pid ?? 0)).toBe("/bin/sleep");
    });

    it("starts one Node when two launchers of the same service start at once, and the other launcher ends with 1", async () => {
      const worker = service();
      worker.write();
      const both = [worker.start(), worker.start()];
      const lines = await Promise.all(both.map((launcher) => launcher.next()));
      const loser = lines.findIndex((line) => line.includes("another simlock-daemon already runs"));
      expect(loser).not.toBe(-1);
      expect(await both[loser]?.exited).toBe(1);
      expect(lines[1 - loser]).toMatch(/^node \d+ ready /);
      expect(nodesOf(worker)).toHaveLength(1);
    });

    it("starts no Node and ends with 0 when SIGTERM comes while it waits for the previous one", async () => {
      const worker = service();
      worker.write({}, "slow");
      const first = worker.start();
      const firstNode = await first.ready();
      first.child.kill("SIGKILL");
      expect(await first.next()).toBe(`node ${String(firstNode)} asked pipe`);

      const second = worker.start();
      expect(await second.next()).toContain("waiting for the previous Node");
      second.child.kill("SIGTERM");
      process.kill(firstNode, "SIGUSR2");
      expect(await second.exited).toBe(0);
      expect(nodesOf(worker)).toEqual([]);
    });
  },
);
