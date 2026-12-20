import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { defaultWorkerLockPath } from "./ports/host/index.js";
import { fakeCommandEnv, scriptCommand, writeFakeCommand } from "./test-support/fake-command.js";
// @ts-expect-error why: a plain script with no types
import { parseLog } from "../.agents/scripts/slow-lane-log.mjs";
import { HOOK_FAILS, laneVitestRun } from "./test-support/vitest-run.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "slow-e2e.sh");
const PINNED = "0.21.28";

// why: idleNode makes its process with os.fork(), which Windows does not have.
const forks = it.skipIf(process.platform === "win32");

const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // why: most are already stopped by the script under test.
    }
  }
});

// why: the script's Python prints "\r\n" line ends on Windows.
function lf<T extends { stdout: string; stderr: string }>(result: T): T {
  return {
    ...result,
    stdout: result.stdout.replaceAll("\r\n", "\n"),
    stderr: result.stderr.replaceAll("\r\n", "\n"),
  };
}

// why: what `npm install --prefix <folder> agent-device@<version>` leaves in the lane's tools folder.
function agentDeviceInstall(tools: string, version: string, folder = version): string {
  const install = join(tools, `agent-device-${folder}`, "node_modules", "agent-device");
  mkdirSync(join(install, "bin"), { recursive: true });
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "agent-device", version }));
  writeFileSync(join(install, "bin", "agent-device.mjs"), "");
  return join(install, "bin", "agent-device.mjs");
}

// why: a stand-in for npm that records its arguments and, like the real one run in the staging
// folder, leaves the package under node_modules there. With a gate, its nth call writes
// `<gate>.started-<n>` and goes on once `<gate>.open-<n>` exists (or after 10 s), so a test holds
// an install open and chooses which of two ends first.
function fakeNpm(bin: string, calls: string, gate?: string): void {
  mkdirSync(bin, { recursive: true });
  writeFileSync(calls, "");
  const wait =
    gate === undefined
      ? []
      : [
          `n=$(wc -l < "${calls}" | tr -d ' ')`,
          `: > "${gate}.started-$n"`,
          "i=0",
          `while [ ! -e "${gate}.open-$n" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done`,
        ];
  writeFakeCommand(
    bin,
    "npm",
    [
      "#!/bin/sh",
      `echo "$@" >> "${calls}"`,
      ...wait,
      'for spec in "$@"; do :; done',
      "mkdir -p node_modules/agent-device/bin",
      `printf '{"name":"agent-device","version":"%s"}' "\${spec#agent-device@}" > node_modules/agent-device/package.json`,
      ": > node_modules/agent-device/bin/agent-device.mjs",
      "",
    ].join("\n"),
  );
}

async function until(seen: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !seen(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
}

function machine({ installed = true }: { installed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "slow-e2e-"));
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ dependencies: { "@agent-device/proxy": PINNED } }),
  );
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const env = {
    ...process.env,
    SIMLOCK_SLOW_LOCK: join(dir, "lane.lock"),
    SIMLOCK_DEVICE_HOST: "spare",
    SIMLOCK_SLOW_TMP: join(dir, "lane"),
    SIMLOCK_SLOW_MIN_FREE_GIB: "0",
    SIMLOCK_SLOW_WORKER_LOCK: join(dir, "worker.lock"),
    SIMLOCK_SLOW_TOOLS: join(dir, "tools"),
  };
  if (installed) agentDeviceInstall(env.SIMLOCK_SLOW_TOOLS, PINNED);
  const run = (...args: string[]) =>
    lf(
      spawnSync(...scriptCommand(SCRIPT, args), {
        cwd: repo,
        env,
        encoding: "utf8",
        timeout: 60_000,
      }),
    );
  const runWith = (extra: NodeJS.ProcessEnv, ...args: string[]) =>
    lf(
      spawnSync(...scriptCommand(SCRIPT, args), {
        cwd: repo,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 60_000,
      }),
    );
  // why: a call the test does not wait for, so it can act while the script is still at work.
  const start = (extra: NodeJS.ProcessEnv, ...args: string[]) => {
    const child = spawn(...scriptCommand(SCRIPT, args), { cwd: repo, env: { ...env, ...extra } });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk.toString("utf8")));
    const done = new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        child.once("close", (status) => resolve(lf({ status, ...out })));
      },
    );
    return { pid: child.pid, done };
  };
  return {
    dir,
    repo,
    env,
    run,
    runWith,
    start,
    lock: env.SIMLOCK_SLOW_LOCK,
    lane: env.SIMLOCK_SLOW_TMP,
    tools: env.SIMLOCK_SLOW_TOOLS,
  };
}

// why: a process that is not this test's child, as a lane's are not the script's, so it is
// reaped as soon as it stops instead of staying a zombie while spawnSync blocks; `group` makes
// it lead its own process group, as the lane's runner does.
function idleNode(env: NodeJS.ProcessEnv, group = false): number {
  const pid = Number(
    execFileSync(
      "python3",
      [
        "-c",
        [
          "import os, sys",
          "pid = os.fork()",
          "if pid: print(pid); sys.exit(0)",
          `if ${group ? "True" : "False"}: os.setsid()`,
          "fd = os.open(os.devnull, os.O_RDWR)",
          "[os.dup2(fd, n) for n in (0, 1, 2)]",
          `os.execvp("node", ["node", "-e", "setTimeout(() => {}, 60000)"])`,
        ].join("\n"),
      ],
      { env, encoding: "utf8" },
    ),
  );
  started.push(pid);
  return pid;
}

const alive = (pid: number) => spawnSync("kill", ["-0", String(pid)]).status === 0;

const APPLE_SILICON = process.platform === "darwin" && process.arch === "arm64";

// why: a lane run on a host whose xcrun is `xcrun` and whose Android tools are fakes; its pnpm
// prints the progress lines of one iOS test the file skipped and one Android test that passed.
function laneWith({ dir, runWith }: ReturnType<typeof machine>, xcrun: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFakeCommand(bin, "xcrun", xcrun);
  writeFakeCommand(bin, "emulator", "#!/bin/sh\n");
  writeFakeCommand(bin, "adb", "#!/bin/sh\n");
  writeFakeCommand(
    bin,
    "pnpm",
    [
      "#!/bin/sh",
      "echo '2026-11-29T02:00:00.000Z SLOW END skipped 0s e2e/slow-ios-smoke.test.ts > iOS smoke > boots a simulator'",
      "echo '2026-11-29T02:00:01.000Z SLOW START e2e/slow-android-smoke.test.ts > Android smoke > boots'",
      "echo '2026-11-29T02:01:00.000Z SLOW END passed 59s e2e/slow-android-smoke.test.ts > Android smoke > boots'",
      "",
    ].join("\n"),
  );
  const env = {
    ...fakeCommandEnv(bin),
    TMPDIR: join(dir, "tmp"),
    ANDROID_HOME: "",
    ANDROID_SDK_ROOT: "",
  };
  return {
    env,
    run: async () => {
      const log = runWith(env, "e2e/slow-ios-smoke.test.ts").stdout.trim();
      await until(() => existsSync(`${log}.exit`));
      return { log, status: runWith(env, "status").stdout };
    },
  };
}

describe("scripts/slow-e2e.sh", () => {
  it("an unassigned host refuses unattended starts before checking the named revision", () => {
    const { runWith, lock } = machine();
    const host = { SIMLOCK_DEVICE_HOST: "daily" };
    expect(runWith(host, "--commit", "absent").status).toBe(69);
    expect(runWith(host, "host").stderr).toContain("spare");
    expect(existsSync(lock)).toBe(false);
  });

  it("direct Vitest runs can use fakes but cannot start a slow suite without a reservation", () => {
    const source = (file: string) => readFileSync(join(dirname(SCRIPT), "..", file), "utf8");
    const specimen = [
      'import { it } from "vitest";',
      'import "./helpers/setup.js";',
      'it("can run", () => {});',
    ].join("\n");
    const result = laneVitestRun({
      "dist/cli/main.js": "",
      "dist/daemon/main.js": "",
      "dist/mcp/main.js": "",
      "dist/e2e/index.js": "",
      "e2e/helpers/setup.ts": source("e2e/helpers/setup.ts"),
      "e2e/helpers/repo-root.ts": source("e2e/helpers/repo-root.ts"),
      "e2e/fast.test.ts": specimen,
      "e2e/slow-device.test.ts": specimen,
    });
    expect(result.log).toMatch(/SLOW END passed .*e2e\/fast.test.ts/);
    expect(result.log).toContain("Real devices require a reservation");
    expect(result.exit).toBe("1");
  });

  it("status says idle before any run", () => {
    const { run } = machine();

    expect(run("status").stdout).toBe("idle: no slow-lane run yet\n");
  });

  it("status of an ended run counts its tests from the progress lines and prints each failure", () => {
    const { dir, lock, run } = machine();
    const log = join(dir, "run.log");
    writeFileSync(
      log,
      [
        "2026-10-14T09:00:00.000Z SLOW START e2e/a.test.ts > one",
        "2026-10-14T09:01:00.000Z SLOW END passed 60s e2e/a.test.ts > one",
        "2026-10-14T09:01:00.000Z SLOW START e2e/a.test.ts > two",
        "2026-10-14T09:05:00.000Z SLOW END failed 240s e2e/a.test.ts > two",
        "2026-10-14T09:05:00.000Z SLOW ERROR waitFor timed out after 240000ms",
        "",
      ].join("\n"),
    );
    writeFileSync(`${log}.exit`, "1\n");
    writeFileSync(`${lock}.last`, `${log}\n`);

    expect(run("status").stdout).toBe(
      [
        `ended: exit 1, log ${log}`,
        "tests: 1 passed, 1 failed, 0 skipped",
        "END failed 240s e2e/a.test.ts > two",
        "ERROR waitFor timed out after 240000ms",
        "",
      ].join("\n"),
    );
  });

  // why: the log is what vitest really prints for a throwing beforeAll.
  it("status of a run whose suite hook failed prints the suite as failed and its tests as not run because of it", () => {
    const { lock, run, runWith } = machine();
    const real = laneVitestRun(HOOK_FAILS);
    const log = join(real.dir, "run.log");
    writeFileSync(log, real.log);
    writeFileSync(`${log}.exit`, `${real.exit}\n`);
    writeFileSync(`${lock}.last`, `${log}\n`);
    const expected = [
      "tests: 1 passed, 0 failed, 1 skipped",
      "failed: e2e/slow-a.test.ts > lease (iOS) (a hook of the suite): Error: daemon did not start",
      "not run: its suite failed: 1 test in e2e/slow-a.test.ts",
      "",
    ];

    expect(run("status").stdout.split("\n").slice(1)).toEqual(expected);
    // why: a Python whose default encoding is not UTF-8 (Windows' code page; here an ASCII locale) must still read vitest's "❯" in the log.
    const ascii = { LC_ALL: "en_US.US-ASCII", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0" };
    expect(runWith(ascii, "status").stdout.split("\n").slice(1)).toEqual(expected);
  });

  forks(
    "a run logs the platforms the host lacks, and status prints a test skipped for one as not run with the reason, never as passed",
    async () => {
      const host = machine();
      const lane = laneWith(
        host,
        "#!/bin/sh\nprintf '== Runtimes ==\\ntvOS 27.0 (27.0 - 24J5)\\n'\n",
      );

      const { log, status } = await lane.run();

      const output = readFileSync(log, "utf8");
      expect(output).toMatch(/SLOW LOAD [^\n]+\n[^\n]*SLOW END skipped/);
      expect(output).toMatch(
        APPLE_SILICON
          ? /SLOW PLATFORM ios missing: xcrun simctl lists no iOS runtime\n.*SLOW PLATFORM android present\n/
          : /SLOW PLATFORM ios missing: not an Apple-silicon Mac\n.*SLOW PLATFORM android present\n/,
      );
      expect(status.split("\n").slice(1)).toEqual([
        "tests: 1 passed, 0 failed, 1 skipped",
        `not run: ios missing (${APPLE_SILICON ? "xcrun simctl lists no iOS runtime" : "not an Apple-silicon Mac"}): 1 test in e2e/slow-ios-smoke.test.ts`,
        "",
      ]);
      expect(host.runWith(lane.env, "status").status).toBe(0);
      const parsed = parseLog(output) as {
        args: string[];
        loads: unknown[];
        platforms: Record<string, unknown>;
      };
      expect([parsed.args, parsed.loads.length > 0, parsed.platforms["android"]]).toEqual([
        ["e2e/slow-ios-smoke.test.ts"],
        true,
        { state: "present", why: "" },
      ]);
    },
  );

  forks(
    "a run given --commit starts only when that full SHA is the checkout's HEAD, and status then names it; for any other value it exits 65 naming both and starts no lane",
    async () => {
      const host = machine();
      const { env } = laneWith(host, "#!/bin/sh\n");
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", ...args], {
          cwd: host.repo,
          encoding: "utf8",
        }).trim();
      git("commit", "-q", "--allow-empty", "-m", "main");
      const main = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "the PR");
      const tested = git("rev-parse", "HEAD");
      const file = "e2e/slow-android-smoke.test.ts";

      // why: HEAD names whatever is checked out, so it proves nothing about which commit that is.
      const refused = [main, "HEAD"].map((asked) => {
        const { status, stdout, stderr } = host.runWith(env, "--commit", asked, file);
        return { asked, status, stdout, stderr };
      });
      const logsAfterRefusals = readdirSync(env.TMPDIR);

      expect(refused).toEqual(
        [main, "HEAD"].map((asked) => ({
          asked,
          status: 65,
          stdout: "",
          stderr: `wrong checkout: HEAD is ${tested}, not ${asked}; start the lane from the checkout of ${asked}\n`,
        })),
      );
      expect(logsAfterRefusals).toEqual([]);
      expect(existsSync(host.lock)).toBe(false);

      const log = host.runWith(env, "--commit", tested, file).stdout.trim();
      await until(() => existsSync(`${log}.exit`));

      expect(readFileSync(log, "utf8")).toContain(`SLOW ARGS ["${file}"]\n`);
      expect(host.runWith(env, "status").stdout.split("\n").slice(0, 2)).toEqual([
        `ended: exit 0, log ${log}`,
        `commit: ${tested}`,
      ]);
    },
  );

  it.runIf(process.platform === "darwin" && process.arch === "arm64")(
    "on a Mac, an xcrun with no simctl is a missing iOS, and a simctl that is there and fails is not: its skipped tests are skipped by their file",
    async () => {
      const noSimctl = laneWith(
        machine(),
        "#!/bin/sh\necho 'xcrun: error: unable to find utility \"simctl\", not a developer tool or in PATH' >&2\nexit 72\n",
      );
      expect((await noSimctl.run()).status).toContain(
        "not run: ios missing (no simctl): 1 test in e2e/slow-ios-smoke.test.ts",
      );

      const failing = laneWith(
        machine(),
        "#!/bin/sh\necho 'CoreSimulatorService connection became invalid' >&2\nexit 1\n",
      );
      const { log, status } = await failing.run();

      expect(readFileSync(log, "utf8")).toContain(
        "SLOW PLATFORM ios unknown: xcrun simctl list runtimes failed: CoreSimulatorService connection became invalid\n",
      );
      expect(status).toContain(
        "not run: skipped by its file on this machine: 1 test in e2e/slow-ios-smoke.test.ts",
      );
    },
  );

  forks(
    "clean stops a process whose environment names the lane's home, removes the home, and leaves other processes alone",
    async () => {
      const { lane, run } = machine();
      mkdirSync(lane, { recursive: true });
      const leftover = idleNode({ ...process.env, SIMLOCK_HOME: join(lane, "simlock-e2e-abc") });
      const other = idleNode({ ...process.env, SIMLOCK_HOME: join(tmpdir(), "simlock-e2e-other") });
      await new Promise((resolve) => setTimeout(resolve, 300));

      const result = run("clean");

      expect(result.stdout).toMatch(new RegExp(`^stopped ${leftover} \\S*node$`, "m"));
      expect(alive(leftover)).toBe(false);
      expect(alive(other)).toBe(true);
      expect(existsSync(lane)).toBe(false);
    },
  );

  it("clean and stop delete, before removing the lane, the simulators whose durable mark names a lane instance, and no other", () => {
    const { dir, env, lane } = machine();
    const devices = join(dir, "Devices");
    const bin = join(dir, "bin");
    const calls = join(dir, "xcrun-calls.txt");
    mkdirSync(bin);
    writeFakeCommand(bin, "xcrun", `#!/bin/sh\necho "$@" >> "${calls}"\n`);
    const mark = (udid: string, body: string | undefined) => {
      mkdirSync(join(devices, udid), { recursive: true });
      if (body !== undefined) writeFileSync(join(devices, udid, "simlock-mark.json"), body);
    };
    mark("MINE-1", JSON.stringify({ instanceId: "lane-one", token: "t", udid: "MINE-1" }));
    mark("MINE-2", JSON.stringify({ instanceId: "lane-two", token: "t", udid: "MINE-2" }));
    mark("OTHER", JSON.stringify({ instanceId: "somebody-else", token: "t", udid: "OTHER" }));
    mark("NO-INSTANCE", JSON.stringify({ token: "t", udid: "NO-INSTANCE" }));
    mark("UNMARKED", undefined);
    mark("CORRUPT", "{not json");
    const seedLane = () => {
      mkdirSync(join(lane, "simlock-e2e-abc"), { recursive: true });
      mkdirSync(join(lane, "simlock-e2e-def", "gateway"), { recursive: true });
      writeFileSync(
        join(lane, "simlock-e2e-abc", "instance.json"),
        JSON.stringify({ instanceId: "lane-one" }),
      );
      writeFileSync(
        join(lane, "simlock-e2e-def", "gateway", "instance.json"),
        JSON.stringify({ instanceId: "lane-two" }),
      );
    };

    for (const command of ["clean", "stop"]) {
      seedLane();
      writeFileSync(calls, "");
      const result = spawnSync(...scriptCommand(SCRIPT, [command]), {
        cwd: join(dir, "repo"),
        env: { ...env, ...fakeCommandEnv(bin), SIMLOCK_SLOW_DEVICES: devices },
        encoding: "utf8",
        timeout: 60_000,
      });

      expect(result.status, `${command}: ${result.stderr}`).toBe(0);
      const deleted = readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("simctl delete "));
      expect(deleted.sort(), command).toEqual(["simctl delete MINE-1", "simctl delete MINE-2"]);
      expect(existsSync(lane), `${command} removed the lane`).toBe(false);
    }
  });

  forks(
    "a release holds the machine across calls and a stale owner cannot disturb its successor",
    () => {
      const host = machine();
      const { env } = laneWith(host, "#!/bin/sh\n");
      const run = (...args: string[]) => host.runWith(env, ...args);
      const first = run("reserve", "release", "rc-check");
      const token = first.stdout.trim();
      expect(first.status, first.stderr).toBe(0);
      expect(token).toMatch(/^[a-f0-9]{32}$/);
      const status = run("status").stdout;
      expect(status).toContain("running:");
      expect(status).toContain("release");
      expect(status).toContain("rc-check");
      expect(status).toContain("started");
      expect(status).toContain("heartbeat");
      expect(status).not.toContain(token);
      const home = join(host.lane, "simlock-e2e-abc");
      mkdirSync(home, { recursive: true });
      expect(run("check", "--fix").status).toBe(0);
      for (const args of [
        ["e2e/slow-ios-smoke.test.ts"],
        ["reserve", "debug", "other"],
        ["clean"],
        ["stop"],
        ["stop", token],
        ["release", "wrong"],
        ["heartbeat", "wrong"],
      ]) {
        expect(run(...args).status, args.join(" ")).toBe(75);
      }
      expect(existsSync(home)).toBe(true);
      const beat = join(host.lock, "heartbeat");
      const old = new Date(Date.now() - 60_000);
      utimesSync(beat, old, old);
      expect(run("heartbeat", token).status).toBe(0);
      expect(statSync(beat).mtimeMs).toBeGreaterThan(old.getTime());
      utimesSync(beat, new Date(0), new Date(0));
      expect(run("heartbeat", token).status).toBe(75);
      const next = run("reserve", "debug", "next");
      expect(next.status, next.stderr).toBe(0);
      expect(run("release", token).status).toBe(75);
      expect(run("status").stdout).toContain("next");
      expect(run("release", next.stdout.trim()).status).toBe(0);
      expect(run("clean").status).toBe(0);
      expect(existsSync(home)).toBe(false);
    },
  );

  forks("clean is refused while a run holds the lock", () => {
    const { lock, run } = machine();
    const runner = idleNode(process.env);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(runner));

    const result = run("clean");

    expect(result.status).toBe(75);
    expect(result.stderr).toContain(`busy: a slow-lane run holds the lock (pid ${runner})`);
  });

  forks(
    "check stops nothing, keeps the lane's home and passes the lane's own worker while a run holds the lock",
    async () => {
      const { dir, lane, lock, run } = machine();
      mkdirSync(lane, { recursive: true });
      const runner = idleNode(process.env);
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(runner));
      const home = join(lane, "simlock-e2e-abc");
      const daemon = idleNode({ ...process.env, SIMLOCK_HOME: home });
      mkdirSync(join(dir, "worker.lock"));
      writeFileSync(
        join(dir, "worker.lock", "owner.json"),
        JSON.stringify({ folder: home, pid: daemon, startedAt: "t0" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));

      const result = run("check");

      expect([result.status, result.stderr]).toEqual([0, ""]);
      expect(alive(daemon)).toBe(true);
      expect(existsSync(lane)).toBe(true);
    },
  );

  forks(
    "stop ends the running lane's process group, writes exit 143 to its log and frees the lock",
    () => {
      const { dir, lock, run } = machine();
      const runner = idleNode(process.env, true);
      const log = join(dir, "run.log");
      writeFileSync(log, "");
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(runner));
      writeFileSync(join(lock, "log"), log);

      expect(run("stop").status).toBe(75);
      expect(alive(runner)).toBe(true);
      const result = run("stop", "--force");

      expect(result.stdout).toContain(`stopped run ${runner}, log ${log}`);
      expect(alive(runner)).toBe(false);
      expect(readFileSync(`${log}.exit`, "utf8")).toBe("143\n");
      expect(existsSync(lock)).toBe(false);
    },
  );

  it("check exits 69 naming check --fix when the lane has no agent-device of the version package.json pins for @agent-device/proxy, whether it has none or one of another version", () => {
    const { run, tools } = machine({ installed: false });
    const unfit = `unfit: agent-device ${PINNED} is not installed in ${join(tools, `agent-device-${PINNED}`)}; run scripts/slow-e2e.sh check --fix\n`;

    const none = run("check");
    agentDeviceInstall(tools, "0.21.27", PINNED);
    const other = run("check");

    expect([none.status, none.stderr]).toEqual([69, unfit]);
    expect([other.status, other.stderr]).toEqual([69, unfit]);
  });

  it("check --fix installs the pinned agent-device with npm into the lane's tools folder and passes, and a second check --fix runs no npm", () => {
    const { dir, run, runWith, tools } = machine({ installed: false });
    const calls = join(dir, "npm-calls.txt");
    fakeNpm(join(dir, "bin"), calls);
    const folder = join(tools, `agent-device-${PINNED}`);

    const first = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix");
    const second = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix");

    expect([first.status, first.stderr, first.stdout]).toEqual([
      0,
      "",
      `installed agent-device ${PINNED} into ${folder}\n`,
    ]);
    expect([second.status, second.stderr, second.stdout]).toEqual([0, "", ""]);
    expect(readFileSync(calls, "utf8")).toMatch(
      new RegExp(`^install --prefix .+ agent-device@${PINNED.replaceAll(".", "\\.")}\n$`),
    );
    expect(run("check").status).toBe(0);
    expect(readdirSync(tools)).toEqual([`agent-device-${PINNED}`]);
  });

  it("check --fix exits 69 with npm's error when the install fails, and leaves no folder in the lane's tools", () => {
    const { dir, runWith, tools } = machine({ installed: false });
    mkdirSync(join(dir, "bin"));
    writeFakeCommand(
      join(dir, "bin"),
      "npm",
      '#!/bin/sh\necho "npm error code ENOTFOUND" >&2\nexit 1\n',
    );

    const result = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix");

    expect([result.status, result.stderr]).toEqual([
      69,
      `unfit: agent-device ${PINNED} did not install into ${join(tools, `agent-device-${PINNED}`)}: npm error code ENOTFOUND; fix npm or the network, then run scripts/slow-e2e.sh check --fix\n`,
    ]);
    expect(readdirSync(tools)).toEqual([]);
  });

  it("check --fix --dry-run prints the lane home it would remove and the agent-device it would install, and removes and installs nothing", () => {
    const { dir, lane, runWith, tools } = machine({ installed: false });
    const calls = join(dir, "npm-calls.txt");
    fakeNpm(join(dir, "bin"), calls);
    mkdirSync(join(lane, "simlock-e2e-abc"), { recursive: true });
    writeFileSync(join(lane, "simlock-e2e-abc", "disk.img"), Buffer.alloc(3 * 2 ** 20));

    const result = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix", "--dry-run");

    expect([result.status, result.stderr, result.stdout]).toEqual([
      0,
      "",
      `would remove ${lane} (3 MiB)\nwould install agent-device ${PINNED} into ${join(tools, `agent-device-${PINNED}`)}\n`,
    ]);
    expect(existsSync(join(lane, "simlock-e2e-abc", "disk.img"))).toBe(true);
    expect(existsSync(tools)).toBe(false);
    expect(readFileSync(calls, "utf8")).toBe("");
  });

  it("check refuses --dry-run without --fix and any other flag with exit 64", () => {
    const { run } = machine();
    const usage = "usage: scripts/slow-e2e.sh check [--fix [--dry-run]]\n";

    expect([run("check", "--dry-run").status, run("check", "--dry-run").stderr]).toEqual([
      64,
      usage,
    ]);
    expect([run("check", "--force").status, run("check", "--force").stderr]).toEqual([64, usage]);
  });

  forks(
    "check --fix --dry-run names a leftover lane worker as one it would stop, leaves it running, and does not report it as a worker holding the machine",
    async () => {
      const { dir, lane, run } = machine();
      const home = join(lane, "simlock-e2e-abc");
      const daemon = idleNode({ ...process.env, SIMLOCK_HOME: home });
      mkdirSync(join(dir, "worker.lock"));
      writeFileSync(
        join(dir, "worker.lock", "owner.json"),
        JSON.stringify({ folder: home, pid: daemon, startedAt: "t0" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));

      const result = run("check", "--fix", "--dry-run");

      expect([result.status, result.stderr]).toEqual([0, ""]);
      expect(result.stdout).toMatch(new RegExp(`^would stop ${daemon} \\S*node$`, "m"));
      expect(alive(daemon)).toBe(true);
    },
  );

  forks(
    "while a run holds the lock, check --fix runs no npm and exits 69 saying to run it once the lane ends",
    () => {
      const { dir, lock, runWith, tools } = machine({ installed: false });
      const calls = join(dir, "npm-calls.txt");
      fakeNpm(join(dir, "bin"), calls);
      const runner = idleNode(process.env);
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(runner));

      const result = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix");

      expect([result.status, result.stderr]).toEqual([
        69,
        `unfit: agent-device ${PINNED} is not installed in ${join(tools, `agent-device-${PINNED}`)}; run scripts/slow-e2e.sh check --fix once the running lane ends\n`,
      ]);
      expect(readFileSync(calls, "utf8")).toBe("");
    },
  );

  forks(
    "a run installs the pinned agent-device when the lane has none and gives its path to the tests as SIMLOCK_E2E_AGENT_DEVICE, over the one the caller set",
    async () => {
      const { dir, runWith, tools } = machine({ installed: false });
      const bin = join(dir, "bin");
      const seen = join(dir, "seen.txt");
      fakeNpm(bin, join(dir, "npm-calls.txt"));
      writeFakeCommand(
        bin,
        "pnpm",
        `#!/bin/sh\nprintf '%s' "$SIMLOCK_E2E_AGENT_DEVICE" > "${seen}"\n`,
      );
      mkdirSync(join(dir, "tmp"));

      const started = runWith({
        ...fakeCommandEnv(bin),
        SIMLOCK_E2E_AGENT_DEVICE: "/somewhere/else/agent-device.mjs",
        TMPDIR: join(dir, "tmp"),
      });
      const log = started.stdout.trim();
      await until(() => existsSync(`${log}.exit`));

      expect([started.status, log.startsWith(join(dir, "tmp"))]).toEqual([0, true]);
      expect(readFileSync(seen, "utf8")).toBe(
        join(
          tools,
          `agent-device-${PINNED}`,
          "node_modules",
          "agent-device",
          "bin",
          "agent-device.mjs",
        ),
      );
    },
  );

  it("of two check --fix calls installing at once, the one that ends second leaves the install the first put in place untouched, and both pass", async () => {
    const { dir, start, tools } = machine({ installed: false });
    const gate = join(dir, "gate");
    fakeNpm(join(dir, "bin"), join(dir, "npm-calls.txt"), gate);
    const env = fakeCommandEnv(join(dir, "bin"));
    const inUse = join(tools, `agent-device-${PINNED}`, "in-use");

    const second = start(env, "check", "--fix");
    await until(() => existsSync(`${gate}.started-1`));
    const first = start(env, "check", "--fix");
    await until(() => existsSync(`${gate}.started-2`));
    writeFileSync(`${gate}.open-2`, "");
    const firstEnded = await first.done;
    writeFileSync(inUse, "");
    writeFileSync(`${gate}.open-1`, "");
    const secondEnded = await second.done;

    expect([firstEnded.status, secondEnded.status, secondEnded.stderr]).toEqual([0, 0, ""]);
    expect(existsSync(inUse)).toBe(true);
    expect(readdirSync(tools)).toEqual([`agent-device-${PINNED}`]);
  });

  it("check --fix exits 69 saying to remove the folder when the lane's tools hold something else under the pinned version's name, and removes nothing", () => {
    const { dir, runWith, tools } = machine({ installed: false });
    fakeNpm(join(dir, "bin"), join(dir, "npm-calls.txt"));
    const folder = join(tools, `agent-device-${PINNED}`);
    agentDeviceInstall(tools, "0.21.27", PINNED);

    const result = runWith(fakeCommandEnv(join(dir, "bin")), "check", "--fix");

    expect([result.status, result.stderr]).toEqual([
      69,
      `unfit: agent-device ${PINNED} did not install into ${folder}: ${folder} holds something else; remove it, then run scripts/slow-e2e.sh check --fix\n`,
    ]);
    expect(
      JSON.parse(
        readFileSync(join(folder, "node_modules", "agent-device", "package.json"), "utf8"),
      ),
    ).toEqual({ name: "agent-device", version: "0.21.27" });
  });

  forks(
    "a second run, started while the first has held the lock for two minutes installing agent-device, exits 75 naming the first as the holder, and the first then starts its lane",
    async () => {
      const { dir, lock, runWith, start } = machine({ installed: false });
      const bin = join(dir, "bin");
      const gate = join(dir, "gate");
      fakeNpm(bin, join(dir, "npm-calls.txt"), gate);
      writeFakeCommand(bin, "pnpm", "#!/bin/sh\n");
      mkdirSync(join(dir, "tmp"));
      const env = { ...fakeCommandEnv(bin), TMPDIR: join(dir, "tmp") };

      const first = start(env);
      await until(() => existsSync(`${gate}.started-1`));
      const longAgo = new Date(Date.now() - 120_000);
      utimesSync(lock, longAgo, longAgo);
      const second = runWith(env);
      writeFileSync(`${gate}.open-1`, "");
      const firstEnded = await first.done;
      await until(() => existsSync(`${firstEnded.stdout.trim()}.exit`));

      expect(second.status).toBe(75);
      expect(second.stderr).toContain(`busy: slow lane running as pid ${String(first.pid)} from `);
      expect(firstEnded.status).toBe(0);
      expect(readFileSync(`${firstEnded.stdout.trim()}.exit`, "utf8")).toBe("0\n");
    },
  );

  forks("only the starting agent can stop its detached run with its receipt", async () => {
    const host = machine();
    const { env } = laneWith(host, "#!/bin/sh\n");
    const bin = join(host.dir, "bin");
    const ready = join(host.dir, "ready");
    writeFakeCommand(
      bin,
      "pnpm",
      `#!/bin/sh\n"${SCRIPT}" verify || exit 1\n: > "${ready}"\nexec sleep 60\n`,
    );
    const run = (...args: string[]) => host.runWith(env, ...args);
    const start = run("e2e/slow-ios-smoke.test.ts");
    expect(start.status, start.stderr).toBe(0);
    await until(() => existsSync(ready) || existsSync(start.stdout.trim() + ".exit"));
    expect(existsSync(ready)).toBe(true);
    const token = /^owner: ([a-f0-9]{32})$/m.exec(start.stderr)?.[1];
    expect(token).toBeDefined();
    expect(run("stop", "other").status).toBe(75);
    expect(run("status").stdout).toContain("running:");
    expect(run("stop", token!).status).toBe(0);
    expect(readFileSync(start.stdout.trim() + ".exit", "utf8")).toBe("143\n");
    expect(existsSync(host.lock)).toBe(false);
  });

  forks(
    "a run whose lock stop removes while it installs agent-device exits 75 saying so and starts no lane",
    async () => {
      const { dir, run, start } = machine({ installed: false });
      const bin = join(dir, "bin");
      const gate = join(dir, "gate");
      const ran = join(dir, "pnpm-ran.txt");
      fakeNpm(bin, join(dir, "npm-calls.txt"), gate);
      writeFakeCommand(bin, "pnpm", `#!/bin/sh\n: > "${ran}"\n`);
      mkdirSync(join(dir, "tmp"));

      const starting = start({ ...fakeCommandEnv(bin), TMPDIR: join(dir, "tmp") });
      await until(() => existsSync(`${gate}.started-1`));
      const stopped = run("stop", "--force");
      writeFileSync(`${gate}.open-1`, "");
      const ended = await starting.done;

      expect(stopped.stdout).toContain(`stopped run ${String(starting.pid)}, log `);
      expect(ended.status).toBe(75);
      expect(ended.stderr).toContain(
        "stopped: the lane lock was removed while this run was starting\n",
      );
      expect(existsSync(ran)).toBe(false);
    },
  );

  it("the default worker lock path in the script is the one the daemon takes for the current user", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const uid = process.getuid?.() ?? 0;

    const text = /SIMLOCK_SLOW_WORKER_LOCK:-([^}]+)\}/.exec(script)?.[1];

    expect(text?.replace("$(id -u)", String(uid))).toBe(
      defaultWorkerLockPath("linux", uid, tmpdir()),
    );
  });

  forks(
    "check and a run exit 69 with the not fit message, freeing the lane lock, while a live pid holds the worker lock; a stale holder lets them go on",
    () => {
      const { dir, env, run } = machine();
      const holderFolder = "/home/other/.simlock";
      const lockFolder = join(dir, "worker.lock");
      mkdirSync(lockFolder);
      const owner = (pid: number) =>
        writeFileSync(
          join(lockFolder, "owner.json"),
          JSON.stringify({ folder: holderFolder, pid, startedAt: "t0" }),
        );
      const pid = idleNode(env);
      owner(pid);
      const refusal = `not fit: a Simlock worker holds this machine (pid ${pid}, folder ${holderFolder}); stop it first: SIMLOCK_HOME=${holderFolder} simlock daemon stop\n`;

      const check = run("check");
      const started = run();
      owner(2_147_483_646);
      const stale = run("check");

      expect([check.status, check.stderr]).toEqual([69, refusal]);
      expect([started.status, started.stderr]).toEqual([69, refusal]);
      expect(existsSync(env.SIMLOCK_SLOW_LOCK)).toBe(false);
      expect([stale.status, stale.stderr]).toEqual([0, ""]);
    },
  );
});
