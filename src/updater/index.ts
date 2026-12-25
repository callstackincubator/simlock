import { join } from "node:path";

import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import {
  DATA_DIRECTORY_MODE,
  daemonDataDirectory,
  type DaemonRole,
  type NpmCli,
  type NpmOutcome,
} from "../ports/service/index.js";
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
  /** why: ADR 0147 §2: the package's hash in hex, as the daemon found it signed before it started this; absent when the daemon did not check who built the release. */
  readonly sha512?: string;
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
const STOPPED_LIMIT_MS = 30_000;
const START_LIMIT_MS = 2 * 60_000;
const CALL_LIMIT_MS = 30_000;
const RESULT_FILE = "update-result.json";
const BACKUP_DIRECTORY = "update-backup";
const DOWNLOAD_DIRECTORY = "update-download";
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

// why: a daemon the user stopped has no admin.token to stop it with; the wait that follows sees whether one still runs.
function updateProbe(clock: Clock, probe: DaemonProbe): DaemonProbe {
  const bound = boundProbe(clock, probe);
  return { ...bound, stop: () => bound.stop().catch(() => undefined) };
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
  {
    dataDirectory = options.dataDirectory,
    rolledBack = stage === "restarting",
  }: { readonly dataDirectory?: string; readonly rolledBack?: boolean } = {},
): Promise<void> {
  const { clock, filesystem, from, to } = options;
  await filesystem.writeFileAtomic(
    join(dataDirectory, RESULT_FILE),
    JSON.stringify({ from, to, stage, message, at: clock.now(), rolledBack }),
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

// why: the worker of the gateway's install is run through the same steps as the gateway, as the worker role with its own probe and data directory.
function workerOf(options: UpdateRun): RunCommon | undefined {
  const { clock, withWorker } = options;
  if (withWorker === undefined) return undefined;
  const { dataDirectory, probe } = withWorker;
  return { ...options, role: "worker", probe: updateProbe(clock, probe), dataDirectory };
}

// why: a spawn that fails rejects, and past the stop that must not end the updater before it has started the daemons again.
async function failureOf(npm: Promise<NpmOutcome>): Promise<string | undefined> {
  try {
    const outcome = await npm;
    return outcome.ok ? undefined : outcome.message;
  } catch (error: unknown) {
    return errorMessage(error);
  }
}

// why: ADR 0147 §9: only the version this install came from is taken straight from the registry, unchecked, since a machine that is down must come back.
function installOld({ from, npm }: UpdateRun): Promise<string | undefined> {
  return failureOf(npm.install(`simlock@${from}`));
}

// why: ADR 0147 §2: the new version goes into the global install only from its download, also when it is put back under a daemon that runs it: those are the bytes that daemon started from, and no registry can answer something else.
async function installDownloaded(options: UpdateRun): Promise<string | undefined> {
  const { npm, to } = options;
  const notSigned = await differsFromSigned(options);
  if (notSigned !== undefined) return notSigned;
  return failureOf(npm.install(`simlock@${to}`, { downloaded: downloadFolder(options) }));
}

// why: ADR 0147 §2: npm refuses a package that has not the hash its registry named, so with that one equal to the signed one the install can only use the signed bytes. The whole text is compared: npm would take a package that fits any one of several hashes.
async function differsFromSigned(options: UpdateRun): Promise<string | undefined> {
  const { npm, sha512, to } = options;
  if (sha512 === undefined) return undefined;
  let hash = "";
  const failure = await failureOf(
    npm.downloadedHash(`simlock@${to}`, downloadFolder(options)).then((outcome) => {
      if (outcome.ok) hash = outcome.output;
      return outcome;
    }),
  );
  if (failure !== undefined) {
    return `the downloaded package could not be compared with the one that was checked: ${failure}`;
  }
  return hash === `sha512-${Buffer.from(sha512, "hex").toString("base64")}`
    ? undefined
    : "the downloaded package is not the one Simlock's release workflow built";
}

function downloadFolder({ dataDirectory }: RunCommon): string {
  return join(dataDirectory, DOWNLOAD_DIRECTORY);
}

async function removeDownload(options: UpdateRun): Promise<string | undefined> {
  try {
    await options.filesystem.rm(downloadFolder(options));
    return undefined;
  } catch (error: unknown) {
    return errorMessage(error);
  }
}

// why: both roles update one install under one lock, so what a killed updater of the other role left is nobody's by now. It is not used here, so one that stays is no failure.
async function removeLeftDownloads({ filesystem, simlockHome }: UpdateRun): Promise<void> {
  for (const role of ["worker", "gateway"] as const) {
    const folder = join(daemonDataDirectory(simlockHome, role), DOWNLOAD_DIRECTORY);
    await filesystem.rm(folder).catch(() => undefined);
  }
}

async function download(options: UpdateRun): Promise<string | undefined> {
  const { filesystem, npm, to } = options;
  await removeLeftDownloads(options);
  const folder = downloadFolder(options);
  try {
    await filesystem.rm(folder);
    // why: `mkdir` fails on anything still there, so npm never writes through a link somebody put in its place.
    await filesystem.mkdir(folder, { mode: DATA_DIRECTORY_MODE });
  } catch (error: unknown) {
    return `the download folder could not be emptied: ${errorMessage(error)}`;
  }
  return failureOf(npm.download(`simlock@${to}`, folder));
}

// why: a failed download is removed before its failure is written, which on a full disk needs the room.
async function installNew(options: UpdateRun): Promise<string | undefined> {
  const failure = (await download(options)) ?? (await installDownloaded(options));
  if (failure !== undefined) await removeDownload(options);
  return failure;
}

async function startAll(roles: readonly RunCommon[], version: string): Promise<string | undefined> {
  for (const role of roles) {
    const reason = await startDaemon(role, version);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** why: `copied` names the roles whose databases were copied, so a rollback restores only those: with no copy taken, a restore would delete the live files. `kept` is a gateway of the new version another command started. */
interface Replaced {
  readonly copied: readonly RunCommon[];
  readonly kept: boolean;
  readonly reason: string | undefined;
}

async function backUp(role: RunCommon, copied: RunCommon[]): Promise<string | undefined> {
  try {
    await backupDatabases(role);
  } catch (error: unknown) {
    return errorMessage(error);
  }
  copied.push(role);
  return undefined;
}

// why: a command of the user may start the worker again on the new version while the gateway still stops, so the worker's copy is taken right after its own stop, while nothing holds its databases.
async function copyWorker(
  worker: RunCommon | undefined,
): Promise<Pick<Replaced, "copied" | "reason">> {
  const copied: RunCommon[] = [];
  return { copied, reason: worker === undefined ? undefined : await backUp(worker, copied) };
}

async function replaceDaemons(
  options: UpdateRun,
  worker: RunCommon | undefined,
  workerCopy: Pick<Replaced, "copied" | "reason">,
): Promise<Replaced> {
  const copied = [...workerCopy.copied];
  let kept = false;
  try {
    const old = watchOldDaemon(options);
    await options.probe.stop();
    const settled = await awaitOldDaemon(options, old, keepRunning(options.to));
    if (settled !== "free" && settled !== "keep") return { copied, kept, reason: settled.held };
    kept = settled === "keep";
    const roles = [...(worker === undefined ? [] : [worker]), ...(kept ? [] : [options])];
    // why: beside a kept gateway nothing is rolled back, so there is nothing to copy for and no copy to miss.
    const notCopied = kept ? undefined : (workerCopy.reason ?? (await backUp(options, copied)));
    if (notCopied !== undefined) return { copied, kept, reason: notCopied };
    return { copied, kept, reason: await startAll(roles, options.to) };
  } catch (error: unknown) {
    // why: every daemon is stopped by now, so whatever threw is a reason to roll back, never the end of the updater.
    return { copied, kept, reason: errorMessage(error) };
  }
}

export async function runUpdater(given: RunUpdaterOptions): Promise<number> {
  if (given.restart === true) return runRestart(given);
  const options: UpdateRun = { ...given, probe: updateProbe(given.clock, given.probe) };
  options.stdout.on("error", () => undefined);
  writeLine(options, { stage: "installing" });
  const { from, ownPid: pid, role, to, withWorker } = options;
  let other: LiveUpdater | undefined;
  try {
    other = await takeUpdaterLock(options, {
      pid,
      role,
      to,
      ...(withWorker === undefined ? {} : { from, withWorker: true }),
    });
  } catch (error: unknown) {
    return failInstall(options, `the update lock could not be taken: ${errorMessage(error)}`);
  }
  if (other !== undefined) {
    return yieldTo(options, other);
  }
  try {
    return await installAndReplace(options);
  } finally {
    const kept = await removeDownload(options);
    if (kept !== undefined) options.stderr.write(`the download was not removed: ${kept}\n`);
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
  const notInstalled = await installNew(options);
  if (notInstalled !== undefined) return failInstall(options, notInstalled);
  writeLine(options, { stage: "restarting" });
  const worker = workerOf(options);
  if (worker !== undefined) {
    await worker.probe.stop();
    if (!(await waitUntilStopped(worker))) return giveUpOnWorker(options, worker);
  }
  // why: from here on only the old version is installed again, and the databases' copies need the room.
  await removeDownload(options);
  const roles = worker === undefined ? [options] : [worker, options];
  const { copied, kept, reason } = await replaceDaemons(options, worker, await copyWorker(worker));
  if (reason === undefined) {
    await removeBackups(roles);
    return 0;
  }
  if (kept) return reportFailedWorker(options, roles, reason);
  return rollBack(options, roles, copied, reason);
}

async function removeBackups(roles: readonly RunCommon[]): Promise<void> {
  for (const role of roles) await role.filesystem.rm(join(role.dataDirectory, BACKUP_DIRECTORY));
}

async function uninstalled(options: UpdateRun): Promise<boolean> {
  if (await options.filesystem.exists(options.packageRoot)) return false;
  options.stderr.write(`update to ${options.to} ended: simlock was uninstalled\n`);
  return true;
}

// why: the worker was asked to stop and may do so late, and nobody else would start it again.
async function startLateWorker(
  options: UpdateRun,
  worker: RunCommon,
  version: string,
): Promise<void> {
  if (await worker.probe.listening()) return;
  const notStarted = await startAll([worker], version).catch(errorMessage);
  if (notStarted === undefined) return;
  options.stderr.write(`the worker was not started on ${version}: ${notStarted}\n`);
}

// why: a gateway or a worker another command started on the new version meanwhile runs from this install and may have migrated its databases, so the old version is not put back under it; one that started while npm did so gets its version back. `version` is the one that belongs on the disk.
async function reinstall(
  options: UpdateRun,
  worker: RunCommon,
): Promise<{ readonly version: string; readonly failure: string | undefined }> {
  const { from, to } = options;
  const newRuns = async (): Promise<boolean> =>
    (await options.probe.state())?.version === to || (await worker.probe.state())?.version === to;
  if (await newRuns()) return { version: to, failure: undefined };
  const failure = await installOld(options);
  if (failure !== undefined || !(await newRuns())) return { version: from, failure };
  return { version: to, failure: await installDownloaded(options) };
}

// why: the gateway still runs, so nothing is restored: the old version goes back on disk.
async function giveUpOnWorker(options: UpdateRun, worker: RunCommon): Promise<number> {
  const { from, to } = options;
  if (await uninstalled(options)) return 1;
  const { failure, version } = await reinstall(options, worker);
  await removeDownload(options);
  if (failure !== undefined) {
    options.stderr.write(`rollback to ${from} failed: ${failure}\n`);
  } else {
    await startLateWorker(options, worker, version);
  }
  const stuck = "the worker did not stop within 10 minutes";
  const message =
    failure === undefined ? stuck : `${stuck}, and ${version} was not installed again: ${failure}`;
  options.stderr.write(`update to ${to} failed: ${message}\n`);
  const rolledBack = version === from && failure === undefined;
  await writeResult(options, "restarting", message, { rolledBack }).catch(() => undefined);
  writeLine(options, { failed: { stage: "restarting", message } });
  return 1;
}

// why: the kept gateway may have migrated its databases to the new version and no copy from before exists, so neither it nor the install they share goes back. Only the worker is down, and both folders say so: the kept gateway reads its own once this updater has ended.
async function reportFailedWorker(
  options: UpdateRun,
  roles: readonly RunCommon[],
  reason: string,
): Promise<number> {
  const message = `the worker did not start on ${options.to}: ${reason}`;
  options.stderr.write(`update to ${options.to} failed: ${message}\n`);
  for (const { dataDirectory } of roles) {
    await writeResult(options, "restarting", message, { dataDirectory, rolledBack: false }).catch(
      () => undefined,
    );
  }
  await removeBackups(roles).catch(() => undefined);
  return 1;
}

async function rollBack(
  options: UpdateRun,
  roles: readonly RunCommon[],
  copied: readonly RunCommon[],
  reason: string,
): Promise<number> {
  const { from, to } = options;
  // why: one role's failing step must not leave the other role down, so each step of a role is isolated and its failure is reported with the rest.
  const failures: string[] = [];
  const isolated = async (role: RunCommon, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error: unknown) {
      failures.push(`${role.role}: ${errorMessage(error)}`);
    }
  };
  for (const role of roles) {
    await isolated(role, async () => {
      if ((await role.probe.state()) === undefined) return;
      await role.probe.stop();
      await waitUntilStopped(role);
    });
  }
  if (await uninstalled(options)) return 1;
  const notStarted = `${to} did not start: ${reason}`;
  for (const role of roles) {
    const { dataDirectory } = role;
    await isolated(role, () => writeResult(options, "restarting", notStarted, { dataDirectory }));
  }
  const notReinstalled = await installOld(options);
  if (notReinstalled !== undefined) failures.push(notReinstalled);
  else {
    for (const role of roles) {
      await isolated(role, async () => {
        const failure = await restoreAndStart(role, copied.includes(role), from);
        if (failure !== undefined) failures.push(failure);
      });
    }
  }
  if (failures.length === 0) await removeBackups(roles);
  else await reportFailedRollback(options, roles, notStarted, failures.join("; "));
  return 1;
}

// why: the result was written before the rollback, so that the old daemon it starts finds it; one that failed must not go on saying that the old version is back.
async function reportFailedRollback(
  options: UpdateRun,
  roles: readonly RunCommon[],
  notStarted: string,
  why: string,
): Promise<void> {
  const failed = `rollback to ${options.from} failed: ${why}`;
  options.stderr.write(`${failed}\n`);
  for (const { dataDirectory } of roles) {
    await writeResult(options, "restarting", `${notStarted}; ${failed}`, {
      dataDirectory,
      rolledBack: false,
    }).catch(() => undefined);
  }
}

async function restoreAndStart(
  role: RunCommon,
  copied: boolean,
  from: string,
): Promise<string | undefined> {
  if (!(await stopAnsweringDaemon(role))) {
    return "a daemon still holds the socket, so the database copy was not restored";
  }
  // why: with no copy taken, a restore would delete the live files.
  if (copied) await restoreDatabases(role);
  return startDaemon(role, from);
}

// why: under a service manager the service may have restarted a daemon by now; its live databases must not be overwritten.
async function stopAnsweringDaemon(options: RunCommon): Promise<boolean> {
  if (!(await options.probe.listening())) return true;
  await options.probe.stop();
  return waitUntilStopped(options);
}

async function backupDatabases(options: RunCommon): Promise<void> {
  try {
    await copyDatabases(options);
  } catch (error: unknown) {
    throw new Error(`the ${options.role} databases were not copied: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function copyDatabases({ dataDirectory, filesystem }: RunCommon): Promise<void> {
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
      readonly sha512?: string;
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
const SHA512_PATTERN = /^[0-9a-f]{128}$/;
const VALUE_FLAGS = ["--from", "--to", "--pid", "--sha512"];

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
    } else if (VALUE_FLAGS.includes(flag) && argv[index + 1] !== undefined) {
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
    if (["--from", "--to", "--sha512"].some((flag) => values.has(flag))) {
      throw new Error("bad updater arguments: --restart takes no --from, --to or --sha512");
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
  return { from, to, pid, role, ...signedHash(values), ...(withWorker ? { withWorker } : {}) };
}

// why: a hash that is there and cannot be read must end the update, never pass for one that was not given.
function signedHash(values: ReadonlyMap<string, string>): { readonly sha512?: string } {
  const sha512 = values.get("--sha512");
  if (sha512 === undefined) return {};
  if (!SHA512_PATTERN.test(sha512)) throw new Error("bad updater arguments: --sha512 is no hash");
  return { sha512 };
}
