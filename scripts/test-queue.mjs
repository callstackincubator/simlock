#!/usr/bin/env node
// `node scripts/test-queue.mjs <program> [args...]`: runs <program> while holding a lock one OS
// user's checkouts and worktrees share, so at most one such run executes at a time on a machine.
// `pnpm test:changed` runs through it: one pass uses every core, and two at once push tests past
// their 20 s timeout. A run of named test files is cheap and stays unqueued.
//
// The program's output and input are its own, and its exit code is this script's; one that a
// signal ended exits 128 + the signal's number. SIGINT and SIGTERM are passed on to the program,
// and end a run that is still waiting. Exits 2 on a call it cannot read and 127 when the program
// does not start.
//
// The lock is a file, /tmp/simlock-<uid>/test-queue.lock (the folder the daemon's worker lock
// lives in, ADR 0059; under the temp folder on Windows): outside every checkout, the same
// whatever TMPDIR or HOME a session sets, and emptied by a reboot, when every holder is gone. It
// holds the holder's pid, working directory and start time, and is made whole by a hard link, so
// two runs that race for it never both get it and no reader sees it half written. Beside it lie
// each waiting run's claim (`.claim-<pid>-<id>`) and, for an instant, the mark of the run taking
// a dead holder's lock over (`.heir-<hash>`); a later run removes those of runs that were killed.
//
//   waiting    while another run holds the lock, a line on stderr at once and then about every
//              30 s: the holder's pid and directory, and how long this run has waited. Runs are
//              not served in order: the first to look after the lock is freed gets it.
//   dead       a lock whose pid is no longer running (or that names no holder) is taken over,
//              with one line saying so. Only the pid decides; a lock's age never does.
//   bound      after 15 minutes of waiting the script exits 75 naming the holder, and the
//              program never ran. The largest fleet measured is 8 sessions at once and the
//              median pass 2 minutes (issue 2138), so seven runs ahead are done in 14; a holder
//              that outlasts the bound is most likely hung, or its pid now belongs to another
//              program.
//   unusable   exits 69 when the lock's folder cannot be made or written, or on POSIX is not
//              this user's; a folder of this user's that others can enter is closed to them
//              (mode 0700).
//   off        SIMLOCK_TEST_QUEUE=0 runs the program at once with no lock, and so does a
//              non-empty CI: a CI runner has one job and no other session.
//
// SIMLOCK_TEST_QUEUE_WAIT_MS sets the bound. SIMLOCK_TEST_QUEUE_LOCK, _POLL_MS (how often a
// waiting run looks, default 1 s) and _REPORT_MS (how often it prints, default 30 s) exist for
// the script's own tests. Windows queues the same way; there <program> must be a program
// (`node`), never a `.cmd` shim such as node_modules/.bin holds, and a signal ends the program
// without reaching it.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const BUSY = 75;
const UNUSABLE = 69;
const WINDOWS_PENDING = ["EPERM", "EACCES", "EBUSY"];
const env = process.env;
const [program, ...programArgs] = process.argv.slice(2);

function fail(code, message) {
  console.error(`test queue: ${message}`);
  process.exit(code);
}

function milliseconds(name, fallback) {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) {
    fail(2, `${name} takes a number of milliseconds, 0 or more, got "${text}"`);
  }
  return value;
}

if (program === undefined) fail(2, "usage: node scripts/test-queue.mjs <program> [args...]");
const waitMs = milliseconds("SIMLOCK_TEST_QUEUE_WAIT_MS", 15 * 60_000);
const pollMs = milliseconds("SIMLOCK_TEST_QUEUE_POLL_MS", 1000);
const reportMs = milliseconds("SIMLOCK_TEST_QUEUE_REPORT_MS", 30_000);
const lock =
  env.SIMLOCK_TEST_QUEUE_LOCK ||
  (process.platform === "win32"
    ? join(tmpdir(), "simlock", "test-queue.lock")
    : `/tmp/simlock-${process.getuid()}/test-queue.lock`);
const queued = env.SIMLOCK_TEST_QUEUE !== "0" && (env.CI ?? "") === "";

let child;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    // why: a run that is still waiting holds nothing and has started nothing, so the signal just ends it.
    if (child === undefined) process.exit(128 + constants.signals[signal]);
    child.kill(signal);
  });
}

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

// why: nothing here depends on a removal: a file left behind is a dead run's to the next run, and a throw on the way out would replace the program's exit code.
function remove(file) {
  try {
    rmSync(file, { force: true });
  } catch {
    return;
  }
}

// why: a lock that is not JSON with these three fields names no holder, and is nobody's.
function owner(text) {
  try {
    const { folder, pid, startedAt } = JSON.parse(text);
    const whole =
      Number.isInteger(pid) &&
      pid > 0 &&
      typeof folder === "string" &&
      typeof startedAt === "string";
    return whole ? { folder, pid, startedAt } : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid) {
  // why: this run does not hold the lock yet, so its own pid in it is a dead holder's, reused.
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // why: EPERM is a live process of another user; only "no such process" is dead.
    return error.code === "EPERM";
  }
}

// why: /tmp is writable by every user, so on POSIX the folder must be this user's and closed to others, or another user could plant a lock.
function folderProblem(folder) {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (process.getuid === undefined) return undefined;
    const details = lstatSync(folder);
    if (!details.isDirectory()) return "it is not a directory";
    if (details.uid !== process.getuid()) return "it belongs to another user";
    if ((details.mode & 0o777) !== 0o700) chmodSync(folder, 0o700);
    return undefined;
  } catch (error) {
    return error.message;
  }
}

// why: a run killed outright leaves its claim, or its mark as the heir of a dead holder's lock;
// one whose pid is gone is nobody's. A file that names no run stays: a claim is empty for an
// instant while its run writes it.
function removeLeftovers() {
  const folder = dirname(lock);
  const beside = `${basename(lock)}.`;
  for (const name of readdirSync(folder).filter((entry) => entry.startsWith(beside))) {
    const left = owner(read(join(folder, name)) ?? "");
    if (left !== undefined && !alive(left.pid)) remove(join(folder, name));
  }
}

// why: several waiting runs see a dead holder at once, and one that deleted the lock on what it
// read a moment ago could delete the lock another has just taken. So a run first becomes the one
// heir of this very lock, by a hard link named after the lock's content that only one run can
// make, and then renames its claim over the lock: the path is never free in between, and nobody
// but the heir replaces a lock whose holder is dead.
function inherit(seen, holder, claim) {
  const heir = `${lock}.heir-${createHash("sha256").update(seen).digest("hex").slice(0, 16)}`;
  try {
    linkSync(claim, heir);
  } catch {
    // why: an heir killed between its link and its rename would keep every later run out.
    const other = owner(read(heir) ?? "");
    if (other !== undefined && !alive(other.pid)) remove(heir);
    return false;
  }
  try {
    // why: an earlier heir may have finished since the lock was read; then the lock is a live run's.
    if (read(lock) !== seen) return false;
    renameSync(claim, lock);
  } catch {
    return false;
  } finally {
    remove(heir);
  }
  console.error(
    holder === undefined
      ? "test queue: the lock named no holder; took it over"
      : `test queue: pid ${holder.pid} in ${holder.folder} is no longer running; took over its lock`,
  );
  return true;
}

function link(claim) {
  try {
    linkSync(claim, lock);
    return true;
  } catch (error) {
    // why: Windows keeps the name of a deleted file while another run still has it open, and refuses the link with one of these until it is closed.
    const pending = process.platform === "win32" && WINDOWS_PENDING.includes(error.code);
    if (error.code !== "EEXIST" && !pending) throw error;
    return false;
  }
}

// why: a lock that cannot be read was freed between the link and the read, or is being deleted: neither running nor dead, and the next look decides.
function look() {
  const seen = read(lock);
  const holder = seen === undefined ? undefined : owner(seen);
  const running = holder !== undefined && alive(holder.pid);
  return { seen, holder, running, dead: seen !== undefined && !running };
}

function waiting() {
  const started = Date.now();
  let reported;
  return (holder, running) => {
    const waited = Date.now() - started;
    const who =
      holder === undefined
        ? "a lock that names no holder"
        : `pid ${holder.pid} in ${holder.folder} (running since ${holder.startedAt})`;
    const seconds = `${Math.round(waited / 1000)} s`;
    // why: a lock with no live holder, which another run is taking over or deleting, is waited for in silence, and is bounded all the same.
    if (waited >= waitMs && (!running || reported !== undefined)) {
      fail(
        BUSY,
        `gave up after ${seconds} waiting for ${who}; nothing ran. Run it again when that run has ended. If no test run holds it, delete ${lock}. SIMLOCK_TEST_QUEUE_WAIT_MS sets how long to wait.`,
      );
    }
    if (running && (reported === undefined || waited - reported >= reportMs)) {
      console.error(`test queue: waiting for ${who}, waited ${seconds}`);
      reported = waited;
    }
  };
}

async function take() {
  const problem = folderProblem(dirname(lock));
  if (problem !== undefined) throw new Error(problem);
  removeLeftovers();
  const mine = JSON.stringify({
    pid: process.pid,
    folder: process.cwd(),
    startedAt: new Date().toISOString(),
  });
  const claim = `${lock}.claim-${process.pid}-${randomUUID()}`;
  let held = false;
  // why: process.exit skips every finally block, and the lock is freed on any way out but a kill.
  process.on("exit", () => {
    remove(claim);
    if (held && read(lock) === mine) remove(lock);
  });
  writeFileSync(claim, mine, { mode: 0o600 });
  const wait = waiting();
  while (!link(claim)) {
    const { seen, holder, running, dead } = look();
    if (dead && inherit(seen, holder, claim)) break;
    wait(holder, running);
    await sleep(pollMs);
  }
  held = true;
}

if (queued) {
  try {
    await take();
  } catch (error) {
    fail(
      UNUSABLE,
      `${dirname(lock)} cannot hold the lock: ${error.message}; nothing ran. SIMLOCK_TEST_QUEUE=0 runs without the queue.`,
    );
  }
}
// why: nothing above awaits between taking the lock and here, so no signal finds a held lock and no program.
child = spawn(program, programArgs, { stdio: "inherit" });
child.on("error", (error) => {
  const shim =
    process.platform === "win32" && error.code === "ENOENT"
      ? "; on Windows name a program (node <file>), not a .cmd shim"
      : "";
  fail(127, `${program} did not start: ${error.message}${shim}`);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? 128 + constants.signals[signal]);
});
