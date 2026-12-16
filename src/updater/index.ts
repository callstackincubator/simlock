import { join } from "node:path";

import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { DaemonRole, NpmCli } from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";

export { createDaemonProbe, socketHeld } from "./probe.js";

export interface DaemonProbe {
  stop(): Promise<void>;
  listening(): Promise<boolean>;
  state(): Promise<{ readonly health: string; readonly version: string } | undefined>;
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
async function waitUntilStopped(
  { clock, probe, supervisor }: RunCommon,
  pid?: number,
): Promise<boolean> {
  const deadline = clock.now() + STOP_LIMIT_MS;
  while ((await probe.listening()) || (pid !== undefined && supervisor.isAlive(pid))) {
    if (clock.now() >= deadline) return false;
    await sleep(clock, POLL_MS);
  }
  return true;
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
  await options.probe.stop();
  if (!(await waitUntilStopped(options, options.pid))) {
    options.supervisor.signal(options.pid, "SIGKILL");
  }
  const reason = await startDaemon(options, undefined);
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

export async function runUpdater(given: RunUpdaterOptions): Promise<number> {
  if (given.restart === true) return runRestart(given);
  const options = { ...given, probe: boundProbe(given.clock, given.probe) };
  const { npm, probe, to } = options;
  writeLine(options, { stage: "installing" });
  const installed = await npm.install(`simlock@${to}`);
  if (!installed.ok) {
    writeLine(options, { failed: { stage: "installing", message: installed.message } });
    return 1;
  }
  writeLine(options, { stage: "restarting" });
  const worker = workerOf(options);
  if (worker !== undefined && !(await stopWorker(options, worker))) return 1;
  await probe.stop();
  if (!(await waitUntilStopped(options, options.pid))) {
    options.supervisor.signal(options.pid, "SIGKILL");
  }
  const roles = worker === undefined ? [options] : [worker, options];
  for (const role of roles) await backupDatabases(role);
  const reason = await startAll(roles, to);
  if (reason === undefined) {
    await removeBackups(roles);
    return 0;
  }
  return rollBack(options, roles, reason);
}

async function rollBack(
  options: Updating,
  roles: readonly RunCommon[],
  reason: string,
): Promise<number> {
  const { npm, to } = options;
  for (const role of roles) {
    if ((await role.probe.state()) !== undefined) {
      await role.probe.stop();
      await waitUntilStopped(role);
    }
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
    await role.filesystem.writeFileAtomic(join(role.dataDirectory, RESULT_FILE), result, {
      mode: 0o600,
    });
  }
  const reinstalled = await npm.install(`simlock@${options.from}`);
  const failures: string[] = reinstalled.ok
    ? await restoreAll(roles, options.from)
    : [reinstalled.message];
  if (failures.length === 0) {
    await removeBackups(roles);
  } else {
    options.stderr.write(`rollback to ${options.from} failed: ${failures.join("; ")}\n`);
  }
  return 1;
}

async function restoreAll(roles: readonly RunCommon[], from: string): Promise<string[]> {
  const failures: string[] = [];
  for (const role of roles) {
    if (await stopAnsweringDaemon(role)) {
      await restoreDatabases(role);
      const failure = await startDaemon(role, from);
      if (failure !== undefined) failures.push(failure);
    } else {
      failures.push("a daemon still holds the socket, so the database copy was not restored");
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
