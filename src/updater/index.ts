import { join } from "node:path";

import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import {
  restartRecordPath,
  stopAsked,
  type DaemonRole,
  type NpmCli,
} from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";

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
  /** why: the updater's own pid, which names the file a `daemon stop` marks (`restart-record.ts`). */
  readonly updaterPid: number;
  readonly npm: NpmCli;
  readonly probe: DaemonProbe;
  readonly processes: ProcessRunner;
  readonly supervisor: ProcessSupervisor;
  readonly filesystem: Filesystem;
  readonly clock: Clock;
  readonly packageRoot: string;
  readonly dataDirectory: string;
  readonly stdout: { write(chunk: string): void };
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
const START_LIMIT_MS = 2 * 60_000;
const STOP_AGAIN_MS = 30_000;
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

/** why: `gone` latches, so a pid another process takes later is never read as the old daemon again; `line` is read at once, while the pid is still that daemon's. */
interface OldDaemon {
  readonly line: Promise<string | undefined>;
  gone: boolean;
}

type Settled = "free" | "running" | "stop-asked" | "held";

interface SettleOptions {
  readonly limitMs: number;
  /** why: true for a daemon another command started that may stay; every other one is stopped. */
  readonly keep: (version: string) => boolean;
  readonly heedStop: boolean;
  readonly askedAt?: number;
}

const DAEMON_ENTRY = /[\\/]daemon[\\/]main\.js(?: |$)/;

function userAskedToStop(options: RunCommon): Promise<boolean> {
  return stopAsked(
    options.filesystem,
    restartRecordPath(options.dataDirectory, options.updaterPid),
  );
}

function judge(
  other: DaemonState | undefined,
  keep: SettleOptions["keep"],
): "running" | "unwanted" | "unknown" {
  if (other === undefined) return "unknown";
  if (!keep(other.version) || other.health === "failed") return "unwanted";
  return other.health === "running" ? "running" : "unknown";
}

async function look(
  options: RunCommon,
  old: OldDaemon,
  { keep, heedStop }: SettleOptions,
): Promise<"free" | "stop-asked" | "running" | "unwanted" | "unknown"> {
  if (heedStop && (await userAskedToStop(options))) return "stop-asked";
  // why: read before the socket, so a daemon found behind the socket of a gone pid is never the old one.
  old.gone ||= !options.supervisor.isAlive(options.pid);
  const listening = await options.probe.listening();
  if (!old.gone) return "unknown";
  return listening ? judge(await options.probe.state(), keep) : "free";
}

// why: a daemon that accepted daemon.stop still holds the socket and databases while it settles, so "stopped" is a refused connection and an exited pid, never a failed handshake. Once the old pid is gone, whatever answers is a daemon another command started: waiting for that one to go away would end only at the user's own `daemon stop`, and start a daemon again right after it.
async function settle(options: RunCommon, old: OldDaemon, how: SettleOptions): Promise<Settled> {
  const { clock, probe } = options;
  const deadline = clock.now() + how.limitMs;
  let asked = how.askedAt ?? -Infinity;
  for (;;) {
    const seen = await look(options, old, how);
    if (seen !== "unwanted" && seen !== "unknown") return seen;
    if (seen === "unwanted" && clock.now() - asked >= STOP_AGAIN_MS) {
      asked = clock.now();
      await probe.stop();
    }
    if (clock.now() >= deadline) return "held";
    await sleep(clock, POLL_MS);
  }
}

// why: a pid may belong to another process by now, so only one that still shows the command line the old daemon had is killed.
async function isOldDaemon(options: RunCommon, old: OldDaemon): Promise<boolean> {
  const before = await old.line;
  if (before === undefined || !DAEMON_ENTRY.test(before)) return false;
  return (await options.supervisor.commandLine(options.pid)) === before;
}

async function stopOldDaemon(
  options: RunCommon,
  old: OldDaemon,
  keep: SettleOptions["keep"],
): Promise<Settled> {
  await options.probe.stop();
  const settled = await settle(options, old, { limitMs: STOP_LIMIT_MS, keep, heedStop: true });
  if (settled !== "held" || old.gone || !(await isOldDaemon(options, old))) return settled;
  options.supervisor.signal(options.pid, "SIGKILL");
  return settle(options, old, { limitMs: KILL_LIMIT_MS, keep, heedStop: true });
}

function heldReason(options: RunCommon, old: OldDaemon): string {
  return old.gone
    ? "another daemon holds the socket and is not running"
    : `the old daemon (pid ${String(options.pid)}) did not stop`;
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

function writeLine(options: RunUpdaterOptions, line: unknown): void {
  options.stdout.write(`${JSON.stringify(line)}\n`);
}

async function runRestart(options: RestartRun, old: OldDaemon): Promise<number> {
  const settled = await stopOldDaemon(options, old, () => true);
  if (settled === "running" || settled === "stop-asked") return 0;
  const reason =
    settled === "held" ? heldReason(options, old) : await startDaemon(options, undefined);
  if (reason === undefined) return 0;
  options.stderr.write(`restart failed: ${reason}\n`);
  return 1;
}

export async function runUpdater(given: RunUpdaterOptions): Promise<number> {
  const options = { ...given, probe: boundProbe(given.clock, given.probe) };
  const { filesystem, supervisor } = options;
  const record = restartRecordPath(options.dataDirectory, options.updaterPid);
  // why: the launcher wrote it before the daemon answered; a daemon older than that did not. A record that cannot be written costs only a stop during the wait.
  await filesystem.writeFileExclusive(record, "", { mode: 0o600 }).catch(() => undefined);
  const old: OldDaemon = { line: supervisor.commandLine(options.pid), gone: false };
  try {
    return await (options.restart === true ? runRestart(options, old) : runUpdate(options, old));
  } finally {
    await filesystem.rm(record).catch(() => undefined);
  }
}

async function runUpdate(options: UpdateRun, old: OldDaemon): Promise<number> {
  const { npm, to } = options;
  writeLine(options, { stage: "installing" });
  const installed = await npm.install(`simlock@${to}`);
  if (!installed.ok) {
    writeLine(options, { failed: { stage: "installing", message: installed.message } });
    return 1;
  }
  writeLine(options, { stage: "restarting" });
  const settled = await stopOldDaemon(options, old, (version) => version === to);
  if (settled === "running" || settled === "stop-asked") return 0;
  let reason: string | undefined;
  if (settled === "held") {
    reason = heldReason(options, old);
  } else {
    await backupDatabases(options);
    reason = await startDaemon(options, to);
  }
  if (reason === undefined) {
    await options.filesystem.rm(join(options.dataDirectory, BACKUP_DIRECTORY));
    return 0;
  }
  await rollBack(options, old, { reason, copied: settled === "free" });
  return 1;
}

async function rollBack(
  options: UpdateRun,
  old: OldDaemon,
  { reason, copied }: { readonly reason: string; readonly copied: boolean },
): Promise<void> {
  const { clock, npm, probe, to } = options;
  if ((await probe.state()) !== undefined) {
    await stopAnsweringDaemon(options, old);
  }
  await options.filesystem.writeFileAtomic(
    join(options.dataDirectory, RESULT_FILE),
    JSON.stringify({
      from: options.from,
      to,
      stage: "restarting",
      message: `${to} did not start: ${reason}`,
      at: clock.now(),
      rolledBack: true,
    }),
    { mode: 0o600 },
  );
  const reinstalled = await npm.install(`simlock@${options.from}`);
  let rollbackFailure: string | undefined;
  if (reinstalled.ok) {
    if (!(await probe.listening()) || (await stopAnsweringDaemon(options, old))) {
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
}

// why: a service manager, or another command, may have started a daemon by now; its live databases must not be overwritten, so none is kept.
async function stopAnsweringDaemon(options: RunCommon, old: OldDaemon): Promise<boolean> {
  await options.probe.stop();
  const settled = await settle(options, old, {
    limitMs: STOP_LIMIT_MS,
    keep: () => false,
    heedStop: false,
    askedAt: options.clock.now(),
  });
  return settled === "free";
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

// why: a stop the user asked for ends the start as done: the daemon is meant to stay down, and calling it a failed start would roll back and start another.
async function startDaemon(
  options: RunCommon,
  version: string | undefined,
): Promise<string | undefined> {
  if (await userAskedToStop(options)) return undefined;
  const reason = await tryStart(options, version);
  return (await userAskedToStop(options)) ? undefined : reason;
}

async function tryStart(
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
  if (started.code !== 0) return `daemon start: ${started.stderr.trim()}`;
  return awaitRunning(options, version);
}

async function awaitRunning(
  options: RunCommon,
  version: string | undefined,
): Promise<string | undefined> {
  const { clock, probe } = options;
  const deadline = clock.now() + START_LIMIT_MS;
  for (;;) {
    if (await userAskedToStop(options)) return undefined;
    const state = await probe.state();
    if (judge(state, (found) => version === undefined || found === version) === "running") {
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
  readonly npm: NpmCli;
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
