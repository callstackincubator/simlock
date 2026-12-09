import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { defaultWorkerLockPath } from "./ports/host/index.js";
import { removeDirectory } from "./test-support/remove-directory.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "test-queue.mjs");

// why: a stand-in for a test run. It records its start and its end in a file every run of a test
// shares, and ends when its input closes, so a test decides when and never waits on a clock.
const PROGRAM = [
  'const { appendFileSync } = require("node:fs")',
  "const [log, name, code, handled] = process.argv.slice(1)",
  'const say = (what) => appendFileSync(log, what + " " + name + "\\n")',
  'say("start")',
  'if (handled) process.on(handled, () => { console.log("program got " + handled); process.exit(3); })',
  "process.stdin.resume()",
  'process.stdin.on("end", () => { say("end"); process.exit(Number(code)); })',
  'console.log("started " + name)',
].join("; ");

// why: facts Windows does not have (ADR 0087, section 3): `kill` there ends a process outright, so no signal reaches a handler, and a folder has no POSIX mode.
const posix = it.skipIf(process.platform === "win32");

interface Ended {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Run {
  readonly pid: number;
  readonly ended: Promise<Ended>;
  // why: the run's own exit, before its output closes: a program left running when the run dies keeps the output open, and a test would time out instead of failing an assertion.
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  // why: resolves with all the run has printed once that matches, or when the run ends first, so a line that never comes fails an assertion, not a timeout.
  seen(pattern: RegExp): Promise<string>;
  release(): void;
  signal(name: NodeJS.Signals): void;
}

interface StartOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly exit?: number;
  readonly handles?: NodeJS.Signals;
  readonly command?: readonly string[];
}

const children: ChildProcessWithoutNullStreams[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.stdin.end();
    child.kill("SIGKILL");
  }
  for (const folder of folders.splice(0)) await removeDirectory(folder);
});

function queue() {
  const dir = mkdtempSync(join(tmpdir(), "test-queue-"));
  folders.push(dir);
  const lock = join(dir, "locks", "queue.lock");
  const log = join(dir, "programs.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SIMLOCK_TEST_QUEUE_LOCK: lock,
    SIMLOCK_TEST_QUEUE_POLL_MS: "1",
    SIMLOCK_TEST_QUEUE_REPORT_MS: "1",
  };
  // why: CI sets the first and a developer may set the others; each changes what the script does.
  for (const name of ["CI", "SIMLOCK_TEST_QUEUE", "SIMLOCK_TEST_QUEUE_WAIT_MS"]) delete env[name];

  const start = (name: string, options: StartOptions = {}): Run => {
    const cwd = join(dir, name);
    mkdirSync(cwd, { recursive: true });
    const command = options.command ?? [
      process.execPath,
      "-e",
      PROGRAM,
      log,
      name,
      String(options.exit ?? 0),
      ...(options.handles === undefined ? [] : [options.handles]),
    ];
    const child = spawn(process.execPath, [SCRIPT, ...command], {
      cwd,
      env: { ...env, ...options.env },
    });
    children.push(child);
    // why: closing the input of a run that has already ended is an EPIPE nobody waits for.
    child.stdin.on("error", () => undefined);
    const out = { stdout: "", stderr: "" };
    let printed = "";
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        out[stream] += chunk.toString("utf8");
        printed += chunk.toString("utf8");
      });
    }
    const ended = new Promise<Ended>((resolve) => {
      child.once("close", (status) => resolve({ status, ...out }));
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    return {
      pid: child.pid ?? 0,
      ended,
      exited,
      seen: (pattern) =>
        new Promise((resolve) => {
          const look = () => {
            if (!pattern.test(printed)) return;
            child.stdout.off("data", look);
            child.stderr.off("data", look);
            resolve(printed);
          };
          child.stdout.on("data", look);
          child.stderr.on("data", look);
          void ended.then(() => resolve(printed));
          look();
        }),
      release: () => child.stdin.end(),
      signal: (name) => process.kill(child.pid ?? 0, name),
    };
  };
  const finish = (name: string, options: StartOptions = {}): Promise<Ended> => {
    const run = start(name, options);
    run.release();
    return run.ended;
  };
  // why: a lock as another run would have left it, for a holder the test chooses.
  const hold = (pid: number, folder = "/elsewhere/worktree"): string => {
    const text = JSON.stringify({ pid, folder, startedAt: "2026-12-06T10:00:00.000Z" });
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, text);
    return text;
  };
  const programs = (): string[] =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { dir, lock, start, finish, hold, programs };
}

// why: the pid of a process that has ended, so nothing runs under it.
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

const waitingFor = (pid: number, folder: string) =>
  `test queue: waiting for pid ${String(pid)} in ${folder} \\(running since [-0-9T:.Z]+\\), waited \\d+ s\\n`;

describe("the test queue", () => {
  it("starts a second run's program only after the first one's has ended, and until then prints whose pid and directory it waits for and for how long, again at each report interval", async () => {
    const { start, programs } = queue();
    const first = start("first");
    expect(await first.seen(/started first/)).toBe("started first\n");
    // why: a run that never prints its second waiting line gives up at this bound, so the assertion below fails rather than the test's timeout; the first run is released long before it.
    const second = start("second", { env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "10000" } });

    const waiting = await second.seen(/started second|(?:.*\n){2}/);

    expect(waiting).toMatch(new RegExp(`^(?:${waitingFor(first.pid, ".*[\\\\/]first")}){2}`));
    first.release();
    expect(await second.seen(/started second/)).toContain("started second\n");
    second.release();
    expect((await first.ended).status).toBe(0);
    expect((await second.ended).status).toBe(0);
    expect(programs()).toEqual(["start first", "end first", "start second", "end second"]);
  });

  it("runs one program at a time when four runs start together on a dead holder's lock, which exactly one of them takes over", async () => {
    const { hold, start, programs } = queue();
    hold(deadPid());
    // why: three runs wait at once here; at the 1 ms report interval they would print thousands of lines nobody reads.
    const env = { SIMLOCK_TEST_QUEUE_REPORT_MS: "3600000" };
    const waiting = new Map(["a", "b", "c", "d"].map((name) => [name, start(name, { env })]));
    const order: string[] = [];
    let printed = "";

    while (waiting.size > 0) {
      const [name, run] = await Promise.race(
        [...waiting].map(async ([label, started]) => {
          await started.seen(new RegExp(`started ${label}`));
          return [label, started] as const;
        }),
      );
      waiting.delete(name);
      order.push(name);
      run.release();
      const ended = await run.ended;
      expect(ended.status).toBe(0);
      printed += ended.stderr;
    }

    expect(programs()).toEqual(order.flatMap((name) => [`start ${name}`, `end ${name}`]));
    expect(printed.match(/took over its lock\n/g)).toHaveLength(1);
  });

  it("gives up when the bound passes with the holder still running: exit 75, one waiting line within a report interval, the holder and the lock named, and no program started", async () => {
    const { finish, hold, lock, programs } = queue();
    const held = hold(process.pid);

    const run = await finish("late", {
      env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "5", SIMLOCK_TEST_QUEUE_REPORT_MS: "3600000" },
    });

    expect(run.stderr).toMatch(
      new RegExp(
        `^${waitingFor(process.pid, "/elsewhere/worktree")}test queue: gave up after \\d+ s waiting for pid ${String(process.pid)} in /elsewhere/worktree \\(running since 2026-12-06T10:00:00.000Z\\); nothing ran\\. .*delete .*queue\\.lock\\. SIMLOCK_TEST_QUEUE_WAIT_MS sets how long to wait\\.\\n$`,
      ),
    );
    expect(run).toMatchObject({ status: 75, stdout: "" });
    expect(programs()).toEqual([]);
    expect(readFileSync(lock, "utf8")).toBe(held);
  });

  it.each([
    {
      holder: "a holder whose pid is gone",
      lock: (pid: number) => JSON.stringify({ pid, folder: "/gone/worktree", startedAt: "then" }),
      line: (pid: number) =>
        `test queue: pid ${String(pid)} in /gone/worktree is no longer running; took over its lock\n`,
    },
    {
      holder: "no holder",
      lock: () => "not a lock",
      line: () => "test queue: the lock named no holder; took it over\n",
    },
  ])("takes over a lock that names $holder, with one line, and runs", async ({ lock, line }) => {
    const queued = queue();
    const pid = deadPid();
    mkdirSync(dirname(queued.lock), { recursive: true });
    writeFileSync(queued.lock, lock(pid));

    // why: with this bound a lock that is not taken over ends the run with exit 75, where the default would wait 9 minutes.
    const run = await queued.finish("next", { env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "5" } });

    expect(run).toEqual({ status: 0, stdout: "started next\n", stderr: line(pid) });
    expect(queued.programs()).toEqual(["start next", "end next"]);
  });

  it("leaves a dead holder's lock to the live run that is already its heir, and gives up at the bound with exit 75, no program started and both files in place", async () => {
    const { dir, hold, lock, programs, start } = queue();
    const dead = deadPid();
    const held = hold(dead);
    const heir = `${lock}.heir-${createHash("sha256").update(held).digest("hex").slice(0, 16)}`;
    const mark = JSON.stringify({ pid: process.pid, folder: dir, startedAt: "now" });
    writeFileSync(heir, mark);

    const late = start("late", { env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "5" } });
    late.release();
    // why: a run that never gives up is killed here, so its missing exit 75 fails the assertion below, not the test's timeout.
    const stuck = setTimeout(() => late.signal("SIGKILL"), 10_000);
    const run = await late.ended;
    clearTimeout(stuck);

    expect(run.stderr).toMatch(
      new RegExp(
        `^test queue: gave up after \\d+ s waiting for pid ${String(dead)} in /elsewhere/worktree \\(running since 2026-12-06T10:00:00.000Z\\); nothing ran\\.`,
      ),
    );
    expect(run).toMatchObject({ status: 75, stdout: "" });
    expect(programs()).toEqual([]);
    expect(readFileSync(lock, "utf8")).toBe(held);
    expect(readFileSync(heir, "utf8")).toBe(mark);
  });

  it("ends with its program's exit code and frees the lock, so the next run starts with nothing to wait for or take over", async () => {
    const { finish } = queue();

    expect(await finish("failing", { exit: 7 })).toEqual({
      status: 7,
      stdout: "started failing\n",
      stderr: "",
    });
    expect(await finish("next")).toEqual({ status: 0, stdout: "started next\n", stderr: "" });
  });

  it.each([
    ["SIMLOCK_TEST_QUEUE", "0"],
    ["CI", "true"],
  ])(
    "with %s=%s runs at once beside a live holder it would otherwise wait for, and leaves the lock alone",
    async (name, value) => {
      const { finish, hold, lock, programs } = queue();
      const held = hold(process.pid);
      const bound = { SIMLOCK_TEST_QUEUE_WAIT_MS: "5" };
      expect((await finish("queued", { env: bound })).status).toBe(75);

      const run = await finish("unqueued", { env: { ...bound, [name]: value } });

      expect(run).toEqual({ status: 0, stdout: "started unqueued\n", stderr: "" });
      expect(programs()).toEqual(["start unqueued", "end unqueued"]);
      expect(readFileSync(lock, "utf8")).toBe(held);
    },
  );

  it("removes the claim and the heir mark a killed run left beside the lock, and keeps those of a run still alive, a claim not yet written included", async () => {
    const { finish, lock } = queue();
    const left = (pid: number) => JSON.stringify({ pid, folder: "/left", startedAt: "then" });
    const dead = deadPid();
    const live = [`queue.lock.claim-${String(process.pid)}-live`, "queue.lock.heir-live"];
    mkdirSync(dirname(lock));
    for (const [name, text] of [
      [`queue.lock.claim-${String(dead)}-dead`, left(dead)],
      ["queue.lock.heir-dead", left(dead)],
      [live[0], ""],
      [live[1], left(process.pid)],
    ] as const) {
      writeFileSync(join(dirname(lock), name ?? ""), text);
    }

    expect((await finish("run")).status).toBe(0);

    expect(readdirSync(dirname(lock)).sort()).toEqual(live);
  });

  it("exits 69 and starts nothing when the lock's folder cannot be made, naming the folder and the off switch", async () => {
    const { dir, finish, programs } = queue();
    const file = join(dir, "a-file");
    writeFileSync(file, "");

    const run = await finish("blocked", {
      env: { SIMLOCK_TEST_QUEUE_LOCK: join(file, "queue.lock") },
    });

    expect(run.stderr).toContain(`test queue: ${file} cannot hold the lock: `);
    expect(run.stderr).toContain("; nothing ran. SIMLOCK_TEST_QUEUE=0 runs without the queue.\n");
    expect(run).toMatchObject({ status: 69, stdout: "" });
    expect(programs()).toEqual([]);
  });

  it("exits 2 and starts nothing when the bound is not a number of milliseconds, or no program is named", async () => {
    const { finish, programs } = queue();
    expect((await finish("accepted", { env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "5" } })).status).toBe(0);

    const bound = await finish("bound", { env: { SIMLOCK_TEST_QUEUE_WAIT_MS: "soon" } });
    const bare = await finish("bare", { command: [] });

    expect(bound).toEqual({
      status: 2,
      stdout: "",
      stderr:
        'test queue: SIMLOCK_TEST_QUEUE_WAIT_MS takes a number of milliseconds, 0 or more, got "soon"\n',
    });
    expect(bare).toEqual({
      status: 2,
      stdout: "",
      stderr: "test queue: usage: node scripts/test-queue.mjs <program> [args...]\n",
    });
    expect(programs()).toEqual(["start accepted", "end accepted"]);
  });

  it("exits 127 naming a program that does not start, and frees the lock", async () => {
    const { finish } = queue();

    const run = await finish("missing", { command: [join(tmpdir(), "no-such-program")] });

    expect(run.stderr).toMatch(/^test queue: .*no-such-program did not start: .*ENOENT/);
    expect(run).toMatchObject({ status: 127, stdout: "" });
    expect(await finish("next")).toEqual({ status: 0, stdout: "started next\n", stderr: "" });
  });

  it("keeps its default lock in the folder of the daemon's worker lock", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const uid = 501;

    const found = /`(\/tmp\/simlock-)\$\{process\.getuid\(\)\}(\/test-queue\.lock)`/.exec(script);

    expect(dirname([found?.[1], uid, found?.[2]].join(""))).toBe(
      dirname(defaultWorkerLockPath("linux", uid, tmpdir())),
    );
  });

  posix.each(["SIGINT", "SIGTERM"] as const)(
    "passes %s on to its program and ends with that program's exit code, or with 128 + the signal's number when the signal ended it, and frees the lock either way",
    async (signal) => {
      const { finish, start } = queue();
      const handling = start("handling", { handles: signal });
      expect(await handling.seen(/started handling/)).toBe("started handling\n");

      handling.signal(signal);

      expect(await handling.exited).toEqual({ code: 3, signal: null });
      expect(await handling.ended).toEqual({
        status: 3,
        stdout: `started handling\nprogram got ${signal}\n`,
        stderr: "",
      });
      const dying = start("dying");
      expect(await dying.seen(/started dying/)).toBe("started dying\n");
      dying.signal(signal);
      expect(await dying.exited).toEqual({ code: 128 + constants.signals[signal], signal: null });
      expect(await dying.ended).toEqual({
        status: 128 + constants.signals[signal],
        stdout: "started dying\n",
        stderr: "",
      });
      expect(await finish("next")).toEqual({ status: 0, stdout: "started next\n", stderr: "" });
    },
  );

  posix(
    "ends a run that is still waiting on SIGTERM, with exit 143, no program started and the holder's lock in place",
    async () => {
      const { hold, lock, programs, start } = queue();
      const held = hold(process.pid);
      const run = start("waiting");
      expect(await run.seen(/waiting for/)).toMatch(/^test queue: waiting for pid/);

      run.signal("SIGTERM");

      expect((await run.ended).status).toBe(143);
      expect(programs()).toEqual([]);
      expect(readFileSync(lock, "utf8")).toBe(held);
    },
  );

  posix("closes the lock's folder to other users before it takes the lock", async () => {
    const { finish, lock } = queue();
    mkdirSync(dirname(lock));
    chmodSync(dirname(lock), 0o755);

    expect((await finish("run")).status).toBe(0);

    expect(statSync(dirname(lock)).mode & 0o777).toBe(0o700);
  });
});
