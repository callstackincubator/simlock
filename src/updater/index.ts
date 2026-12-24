import { join } from "node:path";

import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { DaemonRole, NpmCli } from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";

import { errorMessage } from "../shared/error-message/index.js";
import { releaseUpdaterLock, takeUpdaterLock, type LiveUpdater } from "./lock.js";
import { recordRestart } from "./restart-record.js";

export { liveUpdater, type LiveUpdater } from "./lock.js";
export { readRestart, type RestartRecord } from "./restart-record.js";
export { createDaemonProbe, socketHeld } from "./probe.js";

interface DaemonState {
  readonly health: string;
  readonly version: string;
}

export interface DaemonProbe {
  stop(): Promise<void>;
  listening(): Promise<boolean>;
  state(): Promise<DaemonState | undefined>;
}

interface RunCommon {
  readonly role: DaemonRole;
  readonly pid: number;
  readonly npm: NpmCli;
  readonly probe: DaemonProbe;
  readonly processes: ProcessRunner;
  readonly supervisor: ProcessSupervisor;
  readonly filesystem: Filesystem;
  readonly clock: Clock;
  readonly packageRoot: string;
  readonly dataDirectory: string;
  readonly simlockHome: string;
  readonly ownPid: number;
  readonly stdout: {
    write(chunk: string): unknown;
    on(event: "error", listener: () => void): unknown;
  };
  readonly stderr: { write(chunk: string): void };
}

interface UpdateRun extends RunCommon {
  readonly restart?: undefined;
  readonly from: string;
  readonly to: string;
}

/** why: ADR 0099 §6: stop, wait and start again, with no install, no database copy and no rollback. */
interface RestartRun extends RunCommon {
  readonly restart: true;
}

export type RunUpdaterOptions = UpdateRun | RestartRun;

const POLL_MS = 500;
const STOP_LIMIT_MS = 10 * 60_000;
const KILL_LIMIT_MS = 30_000;
const STOP_AGAIN_MS = 30_000;
const STOPPED_LIMIT_MS = 30_000;
const START_LIMIT_MS = 2 * 60_000;
const CALL_LIMIT_MS = 30_000;
const RESULT_FILE = "update-result.json";
const BACKUP_DIRECTORY = "update-backup";
const DATABASE_FILES = ["state.db", "history.db"].flatMap((name) => [
  name,
  `${name}-wal`,
  `${name}-shm`,
]);

function sleep(clock: Clock, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(milliseconds, resolve);
  });
}

// why: a daemon that accepted daemon.stop still holds the socket and databases while it settles, so "stopped" is a refused connection (and, for the old daemon, an exited pid), never a failed handshake.
async function waitUntilStopped({ clock, probe }: RunCommon): Promise<boolean> {
  const deadline = clock.now() + STOP_LIMIT_MS;
  while (await probe.listening()) {
    if (clock.now() >= deadline) return false;
    await sleep(clock, POLL_MS);
  }
  return true;
}

/** why: `gone` latches, so a pid another process takes later is never read as the old daemon again; `line` is read at once, while the pid is still that daemon's. */
interface OldDaemon {
  readonly line: Promise<string | undefined>;
  gone: boolean;
}

/** why: what to do with a daemon another command started once the old one was gone. */
type Judge = (other: DaemonState) => "keep" | "stop" | "starting" | "wait";

const keepRunning =
  (installed: string): Judge =>
  ({ health, version }) => {
    if (version !== installed) return "stop";
    if (health === "running") return "keep";
    return health === "failed" ? "wait" : "starting";
  };

const DAEMON_ENTRY = /[\\/]daemon[\\/]main\.js(?: |$)/;

async function look(
  { pid, probe, supervisor }: RunCommon,
  old: OldDaemon,
  judge: Judge,
): Promise<"free" | ReturnType<Judge>> {
  // why: read before the socket, so a daemon found behind the socket of a gone pid is never the old one.
  old.gone ||= !supervisor.isAlive(pid);
  const listening = await probe.listening();
  if (!old.gone) return "wait";
  if (!listening) return "free";
  const other = await probe.state();
  return other === undefined ? "wait" : judge(other);
}

// why: once the old pid is gone, whatever answers is a daemon another command started. Waiting for that one to go away would end only at the user's own `daemon stop`, and start a daemon again right after it.
async function settle(
  options: RunCommon,
  old: OldDaemon,
  judge: Judge,
  limitMs: number,
): Promise<"free" | "keep" | "held"> {
  const { clock, probe } = options;
  let deadline = clock.now() + limitMs;
  let started = false;
  let askAt = clock.now();
  for (;;) {
    const seen = await look(options, old, judge);
    if (seen === "free" || seen === "keep") return seen;
    if (seen === "starting" && !started) {
      // why: ADR 0042 §8 gives a new daemon this long to run, however little of the wait for the old one is left; only the first sight counts, so one that restarts forever still ends the wait.
      started = true;
      deadline = clock.now() + START_LIMIT_MS;
    }
    if (seen === "stop" && clock.now() >= askAt) {
      askAt = clock.now() + STOP_AGAIN_MS;
      await probe.stop();
    }
    if (clock.now() >= deadline) return "held";
    await sleep(clock, POLL_MS);
  }
}

// why: a pid may be another program's by now, which means the old daemon is gone. One whose command line cannot be read proves nothing, so it is neither killed nor taken for gone.
async function killOldDaemon(options: RunCommon, old: OldDaemon): Promise<void> {
  const { pid, supervisor } = options;
  const [before, now] = [await old.line, await supervisor.commandLine(pid)];
  if (now === undefined) return;
  if (!DAEMON_ENTRY.test(now) || (before !== undefined && now !== before)) old.gone = true;
  else if (before !== undefined) supervisor.signal(pid, "SIGKILL");
}

function watchOldDaemon({ pid, supervisor }: RunCommon): OldDaemon {
  return { line: supervisor.commandLine(pid), gone: false };
}

async function awaitOldDaemon(
  options: RunCommon,
  old: OldDaemon,
  judge: Judge,
): Promise<"free" | "keep" | { readonly held: string }> {
  let settled = await settle(options, old, judge, STOP_LIMIT_MS);
  if (settled === "held" && !old.gone) {
    await killOldDaemon(options, old);
    settled = await settle(options, old, judge, KILL_LIMIT_MS);
  }
  if (settled !== "held") return settled;
  return {
    held: old.gone
      ? "another daemon holds the socket and does not run"
      : `the old daemon (pid ${String(options.pid)}) did not stop`,
  };
}

// why: a daemon that holds the socket but never answers must cost one call's limit, not the whole update.
async function within<T>(clock: Clock, limitMs: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<Clock["setTimer"]> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = clock.setTimer(limitMs, () => resolve(undefined));
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    if (timer !== undefined) clock.cancel(timer);
  }
}

function boundProbe(clock: Clock, probe: DaemonProbe): DaemonProbe {
  return {
    stop: async () => {
      await within(clock, CALL_LIMIT_MS, probe.stop());
    },
    listening: async () => (await within(clock, CALL_LIMIT_MS, probe.listening())) ?? true,
    state: () => within(clock, CALL_LIMIT_MS, probe.state()),
  };
}

// why: the pipe breaks when the daemon that reads it stops, and the update goes on without it.
function writeLine(options: UpdateRun, line: unknown): void {
  try {
    options.stdout.write(`${JSON.stringify(line)}\n`);
  } catch {
    return;
  }
}

async function writeResult(
  options: UpdateRun,
  stage: "installing" | "restarting",
  message: string,
): Promise<void> {
  const { clock, dataDirectory, filesystem, from, to } = options;
  await filesystem.writeFileAtomic(
    join(dataDirectory, RESULT_FILE),
    JSON.stringify({
      from,
      to,
      stage,
      message,
      at: clock.now(),
      rolledBack: stage === "restarting",
    }),
    { mode: 0o600 },
  );
}

async function runRestart(given: RestartRun): Promise<number> {
  const options = { ...given, probe: boundProbe(given.clock, given.probe) };
  const record = (outcome: Parameters<typeof recordRestart>[2]): Promise<void> =>
    recordRestart(options, options.ownPid, outcome);
  // why: before the stop, so whoever sees the old daemon gone finds the record of what brings the next one.
  await record("running");
  let reason: string | undefined;
  try {
    reason = await stopAndStart(options);
  } catch (error: unknown) {
    await record({ failed: errorMessage(error) });
    throw error;
  }
  if (reason === undefined) {
    await record("done");
    return 0;
  }
  options.stderr.write(`restart failed: ${reason}\n`);
  await record({ failed: reason });
  return 1;
}

async function stopAndStart(options: RestartRun): Promise<string | undefined> {
  // why: any other daemon already runs the installed version and the config on disk; a failed one is going away.
  const judge: Judge = ({ health }) => (health === "failed" ? "wait" : "keep");
  const old = watchOldDaemon(options);
  try {
    await options.probe.stop();
  } catch (error: unknown) {
    return stoppedByAnother(options, old, judge, error);
  }
  const settled = await awaitOldDaemon(options, old, judge);
  if (settled === "keep") return undefined;
  return settled === "free" ? startDaemon(options, undefined) : settled.held;
}

/** why: a stopping daemon removes its admin.token before it frees the socket, so a stop that could not be asked for may be one the user asked for first; starting a daemon would undo it. One that goes on listening was not stopped, and the error stands. */
async function stoppedByAnother(
  options: RestartRun,
  old: OldDaemon,
  judge: Judge,
  error: unknown,
): Promise<string | undefined> {
  const settled = await settle(options, old, judge, STOPPED_LIMIT_MS);
  if (settled === "keep") return undefined;
  if (settled === "held" && (await options.probe.listening())) throw error;
  return "the daemon was stopped meanwhile";
}

async function replaceDaemon(
  options: UpdateRun,
): Promise<{ readonly copied: boolean; readonly reason: string | undefined }> {
  const old = watchOldDaemon(options);
  await options.probe.stop();
  const settled = await awaitOldDaemon(options, old, keepRunning(options.to));
  if (settled === "keep") return { copied: false, reason: undefined };
  if (settled !== "free") return { copied: false, reason: settled.held };
  await backupDatabases(options);
  return { copied: true, reason: await startDaemon(options, options.to) };
}

export async function runUpdater(given: RunUpdaterOptions): Promise<number> {
  if (given.restart === true) return runRestart(given);
  const probe = boundProbe(given.clock, given.probe);
  const options: UpdateRun = {
    ...given,
    // why: a daemon the user stopped has no admin.token to stop it with; the wait that follows sees whether one still runs.
    probe: { ...probe, stop: () => probe.stop().catch(() => undefined) },
  };
  options.stdout.on("error", () => undefined);
  writeLine(options, { stage: "installing" });
  const { ownPid: pid, role, to } = options;
  let other: LiveUpdater | undefined;
  try {
    other = await takeUpdaterLock(options, { pid, role, to });
  } catch (error: unknown) {
    return failInstall(options, `the update lock could not be taken: ${errorMessage(error)}`);
  }
  if (other !== undefined) {
    return yieldTo(options, other);
  }
  try {
    return await installAndReplace(options);
  } finally {
    // why: a lock left behind is stale once this process has ended, so it changes nothing about the update.
    await releaseUpdaterLock(options, pid).catch(() => undefined);
  }
}

async function yieldTo(options: UpdateRun, other: LiveUpdater): Promise<number> {
  const message = `the update to ${other.to} is still running`;
  if (options.supervisor.isAlive(options.pid) || other.to === options.to) {
    return refuseInstall(options, message);
  }
  // why: with its daemon gone nobody reads the pipe, so the next daemon says it; a failure the other updater left there is not replaced.
  const written = await options.filesystem.exists(join(options.dataDirectory, RESULT_FILE));
  return written
    ? refuseInstall(options, message)
    : failInstall(options, `the update to ${other.to} was running`);
}

function refuseInstall(options: UpdateRun, message: string): number {
  options.stderr.write(`update to ${options.to} failed: ${message}\n`);
  writeLine(options, { failed: { stage: "installing", message } });
  return 1;
}

// why: written even while the pipe works, because a daemon that is stopping may never read it; the daemon that does removes the file. A full disk must not keep the line from it.
async function failInstall(options: UpdateRun, message: string): Promise<number> {
  await writeResult(options, "installing", message).catch(() => undefined);
  return refuseInstall(options, message);
}

async function installAndReplace(options: UpdateRun): Promise<number> {
  const { npm, probe, to } = options;
  const installed = await npm.install(`simlock@${to}`);
  if (!installed.ok) return failInstall(options, installed.message);
  writeLine(options, { stage: "restarting" });
  const { copied, reason } = await replaceDaemon(options);
  if (reason === undefined) {
    await options.filesystem.rm(join(options.dataDirectory, BACKUP_DIRECTORY));
    return 0;
  }
  if ((await probe.state()) !== undefined) {
    await probe.stop();
    await waitUntilStopped(options);
  }
  if (!(await options.filesystem.exists(options.packageRoot))) {
    options.stderr.write(`update to ${to} ended: simlock was uninstalled\n`);
    return 1;
  }
  await writeResult(options, "restarting", `${to} did not start: ${reason}`);
  const reinstalled = await npm.install(`simlock@${options.from}`);
  let rollbackFailure: string | undefined;
  if (reinstalled.ok) {
    if (await stopAnsweringDaemon(options)) {
      // why: with no copy taken, a restore would delete the live files.
      if (copied) await restoreDatabases(options);
      rollbackFailure = await startDaemon(options, options.from);
    } else {
      rollbackFailure = "a daemon still holds the socket, so the database copy was not restored";
    }
  } else {
    rollbackFailure = reinstalled.message;
  }
  if (rollbackFailure === undefined) {
    await options.filesystem.rm(join(options.dataDirectory, BACKUP_DIRECTORY));
  } else {
    options.stderr.write(`rollback to ${options.from} failed: ${rollbackFailure}\n`);
  }
  return 1;
}

// why: under a service manager the service may have restarted a daemon by now; its live databases must not be overwritten.
async function stopAnsweringDaemon(options: RunUpdaterOptions): Promise<boolean> {
  if (!(await options.probe.listening())) return true;
  await options.probe.stop();
  return waitUntilStopped(options);
}

async function backupDatabases(options: RunUpdaterOptions): Promise<void> {
  const { dataDirectory, filesystem } = options;
  // why: an earlier failed rollback leaves its copies here, and a stale -wal restored beside a newer database corrupts it.
  await filesystem.rm(join(dataDirectory, BACKUP_DIRECTORY));
  await filesystem.mkdirp(join(dataDirectory, BACKUP_DIRECTORY));
  for (const name of DATABASE_FILES) {
    if (await filesystem.exists(join(dataDirectory, name))) {
      await filesystem.copyFile(
        join(dataDirectory, name),
        join(dataDirectory, BACKUP_DIRECTORY, name),
      );
    }
  }
}

async function restoreDatabases(options: RunUpdaterOptions): Promise<void> {
  const { dataDirectory, filesystem } = options;
  for (const name of DATABASE_FILES) {
    const copy = join(dataDirectory, BACKUP_DIRECTORY, name);
    if (await filesystem.exists(copy)) {
      await filesystem.copyFile(copy, join(dataDirectory, name));
    } else {
      await filesystem.rm(join(dataDirectory, name));
    }
  }
}

async function startDaemon(
  options: RunCommon,
  version: string | undefined,
): Promise<string | undefined> {
  const started = await within(
    options.clock,
    START_LIMIT_MS,
    options.processes.run(
      process.execPath,
      [
        join(options.packageRoot, "dist", "cli", "main.js"),
        ...(options.role === "gateway" ? [] : ["--local"]),
        "daemon",
        "start",
        ...(options.role === "gateway" ? ["--gateway"] : []),
      ],
      { timeoutMs: START_LIMIT_MS },
    ),
  );
  if (started === undefined) return "daemon start: did not exit within 2 minutes";
  if (started.code !== 0) return `daemon start: ${startError(started.stderr)}`;
  return awaitRunning(options, version);
}

/** why: the CLI ends a failure with one JSON line; its message alone is what a person reads, and a start that timed out adds log lines to it. What Node prints when the CLI cannot even load names the reason on a later line, so that text is kept whole. Either way it is one line, as `daemon.log` and an update's failure expect. */
function startError(stderr: string): string {
  const text = stderr.trim();
  try {
    const line = JSON.parse(text.split("\n").at(-1) ?? "") as {
      readonly error?: { readonly message?: unknown };
    } | null;
    const message = line?.error?.message;
    if (typeof message === "string") return message.split("\n", 1)[0] ?? "";
  } catch {
    // why: not the CLI's own error line.
  }
  return text.replace(/\s*\n\s*/g, " ");
}

async function awaitRunning(
  { clock, probe }: RunCommon,
  version: string | undefined,
): Promise<string | undefined> {
  const deadline = clock.now() + START_LIMIT_MS;
  for (;;) {
    const state = await probe.state();
    if (state?.health === "running" && (version === undefined || state.version === version)) {
      return undefined;
    }
    if (state?.health === "failed") return "health failed";
    if (clock.now() >= deadline) return "did not answer within 2 minutes";
    await sleep(clock, POLL_MS);
  }
}

export type InstallCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly foundPath: string };

export async function checkInstall(options: {
  readonly npm: Pick<NpmCli, "globalRoot">;
  readonly filesystem: Filesystem;
  readonly packageRoot: string;
}): Promise<InstallCheck> {
  const { filesystem } = options;
  const foundPath = await filesystem.realpath(options.packageRoot);
  const globalRoot = await options.npm.globalRoot();
  if (globalRoot.ok) {
    try {
      const npmCopy = await filesystem.realpath(join(globalRoot.output.trim(), "simlock"));
      if (npmCopy === foundPath) return { ok: true };
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
    }
  }
  return { ok: false, foundPath };
}

export type UpdaterArguments =
  | {
      readonly restart?: undefined;
      readonly from: string;
      readonly to: string;
      readonly pid: number;
      readonly role: DaemonRole;
    }
  | { readonly restart: true; readonly pid: number; readonly role: DaemonRole };

const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/;

function readFlags(argv: readonly string[]): {
  readonly values: Map<string, string>;
  readonly role: DaemonRole;
  readonly restart: boolean;
} {
  const values = new Map<string, string>();
  let role: DaemonRole = "worker";
  let restart = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (flag === "--gateway") {
      role = "gateway";
    } else if (flag === "--restart") {
      restart = true;
    } else if (["--from", "--to", "--pid"].includes(flag) && argv[index + 1] !== undefined) {
      values.set(flag, argv[index + 1] ?? "");
      index += 1;
    } else {
      throw new Error(`bad updater arguments: ${flag}`);
    }
  }
  return { values, role, restart };
}

export function parseUpdaterArgs(argv: readonly string[]): UpdaterArguments {
  const { values, role, restart } = readFlags(argv);
  const pid = Number(values.get("--pid"));
  if (!Number.isInteger(pid) || pid < 1) {
    throw new Error("bad updater arguments: --pid is required");
  }
  if (restart) {
    if (values.has("--from") || values.has("--to")) {
      throw new Error("bad updater arguments: --restart takes neither --from nor --to");
    }
    return { restart: true, pid, role };
  }
  const from = values.get("--from") ?? "";
  const to = values.get("--to") ?? "";
  if (!VERSION_PATTERN.test(from) || !VERSION_PATTERN.test(to)) {
    throw new Error("bad updater arguments: --from, --to and --pid are required");
  }
  return { from, to, pid, role };
}
