import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { defaultWorkerLockPath } from "./ports/host/index.js";
import { fakeCommandEnv, scriptCommand, writeFakeCommand } from "./test-support/fake-command.js";
import { laneVitestRun } from "./test-support/vitest-run.js";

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

// why: a lane run on a host whose xcrun is `xcrun` and whose Android tools are fakes; its pnpm
// prints the progress lines of one iOS test the file skipped and one Android test that passed.

describe("scripts/slow-e2e.sh", () => {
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

  it("the default worker lock path in the script is the one the daemon takes for the current user", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const uid = process.getuid?.() ?? 0;

    const text = /SIMLOCK_SLOW_WORKER_LOCK:-([^}]+)\}/.exec(script)?.[1];

    expect(text?.replace("$(id -u)", String(uid))).toBe(
      defaultWorkerLockPath("linux", uid, tmpdir()),
    );
  });
});
