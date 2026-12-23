import { join } from "node:path";

import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { DaemonRole, NpmCli } from "../ports/service/index.js";
import { errorMessage } from "../shared/error-message/index.js";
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
  /** why: ADR 0125 §10: a gateway's updater also stops, backs up and starts the worker of its install, through its own probe and data directory. */
  readonly withWorker?: { readonly probe: DaemonProbe; readonly dataDirectory: string };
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

async function stopOldDaemon(
  options: RunCommon,
  judge: Judge,
): Promise<"free" | "keep" | { readonly held: string }> {
  const old: OldDaemon = { line: options.supervisor.commandLine(options.pid), gone: false };
  await options.probe.stop();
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

function writeLine(options: RunUpdaterOptions, line: unknown): void {
  options.stdout.write(`${JSON.stringify(line)}\n`);
}

async function runRestart(given: RestartRun): Promise<number> {
  const options = { ...given, probe: boundProbe(given.clock, given.probe) };
  // why: any other daemon already runs the installed version and the config on disk; a failed one is going away.
  const settled = await stopOldDaemon(options, ({ health }) =>
    health === "failed" ? "wait" : "keep",
  );
  if (settled === "keep") return 0;
  const reason = settled === "free" ? await startDaemon(options, undefined) : settled.held;
  if (reason === undefined) return 0;
  options.stderr.write(`restart failed: ${reason}\n`);
  return 1;
}

// why: the worker of the gateway's install is run through the same steps as the gateway, as the worker role with its own probe and data directory.
function workerOf(options: Updating): RunCommon | undefined {
  if (options.withWorker === undefined) return undefined;
  return {
    ...options,
    role: "worker",
    probe: boundProbe(options.clock, options.withWorker.probe),
    dataDirectory: options.withWorker.dataDirectory,
  };
}

type Updating = UpdateRun & RunCommon;

// why: the gateway is still running, and so is the worker unless it stops late, so nothing is restored: the old version goes back on disk and the failure is reported at `restarting`.
async function stopWorker(options: Updating, worker: RunCommon): Promise<boolean> {
  // why: a worker that is not running has no admin token to stop it with; nothing then holds its socket, which `waitUntilStopped` confirms.
  await worker.probe.stop().catch(() => undefined);
  if (await waitUntilStopped(worker)) return true;
  await options.npm.install(`simlock@${options.from}`);
  writeLine(options, {
    failed: { stage: "restarting", message: "the worker did not stop within 10 minutes" },
  });
  return false;
}

async function startAll(roles: readonly RunCommon[], version: string): Promise<string | undefined> {
  for (const role of roles) {
    const reason = await startDaemon(role, version);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

async function removeBackups(roles: readonly RunCommon[]): Promise<void> {
  for (const role of roles) await role.filesystem.rm(join(role.dataDirectory, BACKUP_DIRECTORY));
}

// why: `copied` names the roles whose databases were copied, so a rollback restores only those: with no copy taken, a restore would delete the live files. A gateway that stays (`keep`) keeps its own files, and the worker, stopped before it, is still started on the new version.
async function replaceDaemon(
  options: Updating,
  worker: RunCommon | undefined,
): Promise<{ readonly copied: readonly RunCommon[]; readonly reason: string | undefined }> {
  const settled = await stopOldDaemon(options, keepRunning(options.to));
  if (settled !== "free" && settled !== "keep") return { copied: [], reason: settled.held };
  const roles = [
    ...(worker === undefined ? [] : [worker]),
    ...(settled === "free" ? [options] : []),
  ];
  // why: a role whose copy threw is not in `copied`, so the rollback never restores half a copy over its live files; the failure is the reason, and the rollback starts both roles again.
  const copied: RunCommon[] = [];
  for (const role of roles) {
    try {
      await backupDatabases(role);
      copied.push(role);
    } catch (error: unknown) {
      return {
        copied,
        reason: `the ${role.role} databases were not copied: ${errorMessage(error)}`,
      };
    }
  }
  return { copied, reason: await startAll(roles, options.to) };
}

export async function runUpdater(given: RunUpdaterOptions): Promise<number> {
  if (given.restart === true) return runRestart(given);
  const options = { ...given, probe: boundProbe(given.clock, given.probe) };
  const { npm, to } = options;
  writeLine(options, { stage: "installing" });
  const installed = await npm.install(`simlock@${to}`);
  if (!installed.ok) {
    writeLine(options, { failed: { stage: "installing", message: installed.message } });
    return 1;
  }
  writeLine(options, { stage: "restarting" });
  const worker = workerOf(options);
  if (worker !== undefined && !(await stopWorker(options, worker))) return 1;
  const roles = worker === undefined ? [options] : [worker, options];
  const { copied, reason } = await replaceDaemon(options, worker);
  if (reason === undefined) {
    await removeBackups(roles);
    return 0;
  }
  return rollBack(options, roles, copied, reason);
}

async function rollBack(
  options: Updating,
  roles: readonly RunCommon[],
  copied: readonly RunCommon[],
  reason: string,
): Promise<number> {
  const { npm, to } = options;
  // why: one role's failing step must not leave the other role down, so each step of a role is isolated and its failure is reported with the rest.
  const failed: string[] = [];
  const isolated = async (role: RunCommon, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error: unknown) {
      failed.push(`${role.role}: ${errorMessage(error)}`);
    }
  };
  for (const role of roles) {
    await isolated(role, async () => {
      if ((await role.probe.state()) !== undefined) {
        await role.probe.stop();
        await waitUntilStopped(role);
      }
    });
  }
  const result = JSON.stringify({
    from: options.from,
    to,
    stage: "restarting",
    message: `${to} did not start: ${reason}`,
    at: options.clock.now(),
    rolledBack: true,
  });
  for (const role of roles) {
    await isolated(role, () =>
      role.filesystem.writeFileAtomic(join(role.dataDirectory, RESULT_FILE), result, {
        mode: 0o600,
      }),
    );
  }
  const reinstalled = await npm.install(`simlock@${options.from}`);
  const failures: string[] = [
    ...failed,
    ...(reinstalled.ok ? await restoreAll(roles, copied, options.from) : [reinstalled.message]),
  ];
  if (failures.length === 0) {
    await removeBackups(roles);
  } else {
    options.stderr.write(`rollback to ${options.from} failed: ${failures.join("; ")}\n`);
  }
  return 1;
}

async function restoreAll(
  roles: readonly RunCommon[],
  copied: readonly RunCommon[],
  from: string,
): Promise<string[]> {
  const failures: string[] = [];
  for (const role of roles) {
    try {
      if (await stopAnsweringDaemon(role)) {
        if (copied.includes(role)) await restoreDatabases(role);
        const failure = await startDaemon(role, from);
        if (failure !== undefined) failures.push(failure);
      } else {
        failures.push("a daemon still holds the socket, so the database copy was not restored");
      }
    } catch (error: unknown) {
      // why: a role whose restore threw must not keep the other role from being started again.
      failures.push(`${role.role}: ${errorMessage(error)}`);
    }
  }
  return failures;
}

// why: under a service manager the service may have restarted a daemon by now; its live databases must not be overwritten.
async function stopAnsweringDaemon(options: RunCommon): Promise<boolean> {
  if (!(await options.probe.listening())) return true;
  await options.probe.stop();
  return waitUntilStopped(options);
}

async function backupDatabases(options: RunCommon): Promise<void> {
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

async function restoreDatabases(options: RunCommon): Promise<void> {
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
  if (started.code !== 0) return `daemon start: ${started.stderr.trim()}`;
  return awaitRunning(options, version);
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
      readonly withWorker?: true;
    }
  | {
      readonly restart: true;
      readonly pid: number;
      readonly role: DaemonRole;
      readonly withWorker?: undefined;
    };

const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/;

function readFlags(argv: readonly string[]): {
  readonly values: Map<string, string>;
  readonly role: DaemonRole;
  readonly restart: boolean;
  readonly withWorker: boolean;
} {
  const values = new Map<string, string>();
  let role: DaemonRole = "worker";
  let restart = false;
  let withWorker = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (flag === "--gateway") {
      role = "gateway";
    } else if (flag === "--restart") {
      restart = true;
    } else if (flag === "--with-worker") {
      withWorker = true;
    } else if (["--from", "--to", "--pid"].includes(flag) && argv[index + 1] !== undefined) {
      values.set(flag, argv[index + 1] ?? "");
      index += 1;
    } else {
      throw new Error(`bad updater arguments: ${flag}`);
    }
  }
  return { values, role, restart, withWorker };
}

export function parseUpdaterArgs(argv: readonly string[]): UpdaterArguments {
  const { values, role, restart, withWorker } = readFlags(argv);
  const pid = Number(values.get("--pid"));
  if (!Number.isInteger(pid) || pid < 1) {
    throw new Error("bad updater arguments: --pid is required");
  }
  if (restart) {
    if (values.has("--from") || values.has("--to")) {
      throw new Error("bad updater arguments: --restart takes neither --from nor --to");
    }
    if (withWorker) throw new Error("bad updater arguments: --restart takes no --with-worker");
    return { restart: true, pid, role };
  }
  const from = values.get("--from") ?? "";
  const to = values.get("--to") ?? "";
  if (!VERSION_PATTERN.test(from) || !VERSION_PATTERN.test(to)) {
    throw new Error("bad updater arguments: --from, --to and --pid are required");
  }
  if (withWorker && role !== "gateway") {
    throw new Error("bad updater arguments: --with-worker is for a gateway's update");
  }
  return { from, to, pid, role, ...(withWorker ? { withWorker } : {}) };
}
