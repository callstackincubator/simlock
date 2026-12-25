import { join } from "node:path";

import { z } from "zod";

import type { EventBus } from "../bus/index.js";
import { isNewerVersion, olderVersionMessage } from "../contract/grammar/index.js";
import { updateFailureSchema, type UpdateFailure, type UpdateState } from "../contract/index.js";
import type { UpdateHold } from "../leasing/index.js";
import { checkInstall, liveUpdater, type LiveUpdater } from "../updater/index.js";
import { DispatchError } from "../dispatch/index.js";
import {
  createAutoUpdateFile,
  type AutoUpdateFile,
  type AutoUpdateRecord,
} from "./auto-update-state.js";
import type { Settings } from "./settings.js";
import { databaseRefusal, type StoredDatabases } from "./stored-databases.js";
import { isMissingPathError, type Filesystem } from "../ports/filesystem/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type {
  DaemonRole,
  LaunchedUpdater,
  NpmCli,
  ReleaseCheck,
  UpdaterLauncher,
} from "../ports/service/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";

export interface UpdateInput {
  readonly version?: string | undefined;
  readonly force?: boolean | undefined;
  readonly query?: boolean | undefined;
}

export interface UpdateRule {
  /** why: ADR 0142 §8: the call came over the gateway's link of a worker that does not let its gateway go back. */
  readonly refuseOlder: boolean;
}

export interface UpdateProgress {
  readonly update: UpdateState | null;
  readonly lastUpdateFailure: UpdateFailure | null;
  readonly latestVersion: string | null;
}

export interface UpdateOutcome extends UpdateProgress {
  readonly started: boolean;
  readonly upToDate: boolean;
  readonly resolved: string | null;
}

/** why: S1 as the daemon's one copy: a read is the copy in memory once the file was read, and `update` reads and replaces that copy in one turn, then writes it in call order, so no call lands between another's read and write. There is no plain write: a record read earlier would bring back what the start or an attempt has changed since. `peek` is the copy as it is now, empty until the first read ends. */
export interface CoordinatedAutoFile extends Pick<AutoUpdateFile, "read"> {
  update(edit: (record: AutoUpdateRecord) => AutoUpdateRecord): Promise<AutoUpdateRecord>;
  peek(): AutoUpdateRecord;
}

type AutomaticStart = "started" | "superseded" | "cancelled";

export interface UpdateCoordinator {
  request(input: UpdateInput, rule?: UpdateRule): Promise<UpdateOutcome>;
  state(): UpdateProgress;
  restart(): Promise<void>;
  /** why: every refusal an automatic update of `to` can meet, asked before any lease is held for it. */
  requireInstall(to: string, options?: { readonly withWorker?: boolean }): Promise<void>;
  newerOnDisk(to: string): Promise<boolean>;
  autoState(): AutoUpdateRecord;
  autoFile(): CoordinatedAutoFile;
  automaticReady(): boolean;
  startAutomatic(
    to: string,
    canStart: () => boolean,
    options?: { readonly withWorker?: boolean },
  ): Promise<AutomaticStart>;
  readResultFile(): Promise<void>;
  announceResultFile(): void;
  stop(): Promise<void>;
}

export interface UpdateCoordinatorOptions {
  readonly npm: Pick<NpmCli, "view" | "globalRoot">;
  readonly latestVersion: () => string | null;
  readonly databases: StoredDatabases;
  /** why: ADR 0147 §6: `null` with `update.verify` off: no server is asked and no hash compared. */
  readonly releaseCheck: ReleaseCheck | null;
  readonly launcher: UpdaterLauncher;
  readonly settings: Pick<Settings, "fileProblem">;
  readonly leasing: UpdateHold;
  readonly logger: Logger;
  readonly registry: { readonly snapshot: { readonly leases: readonly unknown[] } };
  readonly eventBus: Pick<EventBus, "emit" | "subscribe">;
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly supervisor: Pick<ProcessSupervisor, "isAlive" | "commandLine">;
  readonly otherRoleRunning: () => Promise<boolean>;
  readonly version: string;
  readonly packageRoot: string;
  readonly simlockHome: string;
  readonly dataDirectory: string;
  readonly role: DaemonRole;
  readonly logPath: string;
  readonly pid: number;
}

const MESSAGE_MAX = 2000;
const WORKER_REMEDY =
  "This worker does not let its gateway install an older version. To allow it, run simlock config set gateway.allowDowngrade true and simlock daemon restart on the worker's machine.";
const RESULT_FILE = "update-result.json";
const UPDATER_POLL_MS = 2_000;
// why: above every wait of an updater that has started this worker, its rollback included, so past it only one that hangs, or cannot be told from another program, still counts; the worker serves again then.
const SHARED_UPDATE_LIMIT_MS = 30 * 60_000;

// why: a line on the updater's pipe is wire input, so only these two shapes are read and anything else is dropped.
const updaterLineSchema = z.union([
  z.object({ stage: z.enum(["installing", "restarting"]) }),
  z.object({
    failed: z.object({ stage: z.enum(["installing", "restarting"]), message: z.string() }),
  }),
]);

const packageSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+/) });

function describe(error: unknown): string {
  return errorMessage(error);
}

function parseUpdaterLine(line: string): z.infer<typeof updaterLineSchema> | undefined {
  try {
    const parsed = updaterLineSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

interface Release {
  readonly version: string;
  readonly databases: unknown;
}

interface Run {
  readonly from: string;
  readonly to: string;
  /** why: ADR 0147 §2: the hash that was signed when the update was asked for, kept over a wait for leases; `undefined` when the check is off. */
  readonly sha512: string | undefined;
  readonly startedAt: number;
  readonly automatic: boolean;
  readonly withWorker?: boolean;
  forced: boolean;
  stage: UpdateState["stage"];
  leases: number;
}

function stateOf(run: Run): UpdateState {
  const { from, to, startedAt, forced } = run;
  const base = { from, to, forced, startedAt };
  return run.stage === "waiting"
    ? { stage: "waiting", leases: run.leases, ...base }
    : { stage: run.stage, ...base };
}

class Coordinator implements UpdateCoordinator {
  #run: Run | undefined;
  #lastFailure: UpdateFailure | null = null;
  #unannounced: UpdateFailure | undefined;
  #calls: Promise<unknown> = Promise.resolve();
  #restarting = false;
  #loggedOnDisk: string | undefined;
  #auto: AutoUpdateRecord = {};
  #writes: Promise<void> = Promise.resolve();
  #autoLoaded = false;
  #stores = 0;
  #raw: Promise<void> | undefined;
  #committing: Promise<void> = Promise.resolve();
  readonly #autoFile: AutoUpdateFile;
  #stopped = false;
  #earlierUpdater: LiveUpdater | undefined;
  #shared: Extract<UpdateState, { stage: "restarting" }> | undefined;
  #poll: TimerHandle | undefined;
  #installing: Promise<void> | undefined;
  // why: a published release never changes, and an automatic update asks about the same one at every tick, so npm is asked once.
  #release: Release | undefined;
  // why: what our workflow signed for a version never changes, and an automatic update asks about the same one at every tick.
  #signed: { readonly version: string; readonly sha512: string } | undefined;
  readonly #stopping = new AbortController();

  constructor(private readonly options: UpdateCoordinatorOptions) {
    this.#autoFile = createAutoUpdateFile(
      options.filesystem,
      options.dataDirectory,
      options.logger,
    );
    // why: S1 is read as soon as the coordinator exists, so a status asked for after a start shows the pause or halt the file holds before the start's own reconcile ends.
    void this.#loadRaw();
    const leaseEnded = (): void => {
      void this.#leaseEnded();
    };
    options.eventBus.subscribe("lease.released", leaseEnded);
    options.eventBus.subscribe("lease.expired", leaseEnded);
  }

  state(): UpdateProgress {
    return {
      update: this.#run === undefined ? (this.#shared ?? null) : stateOf(this.#run),
      lastUpdateFailure: this.#lastFailure,
      latestVersion: this.options.latestVersion(),
    };
  }

  // why: a call that arrives while another resolves the version waits for it, so two calls never start two updates; a query never waits.
  request(input: UpdateInput, rule?: UpdateRule): Promise<UpdateOutcome> {
    if (input.query === true) return Promise.resolve(this.#outcome(false, null));
    const result = this.#calls.then(() => this.#update(input, rule?.refuseOlder === true));
    this.#calls = result.catch(() => undefined);
    return result;
  }

  // why: ADR 0099 §6: the restart is not an update, so it sets no run and emits no update event; it shares the chain so an update call already resolving its version ends first.
  restart(): Promise<void> {
    const result = this.#calls.then(() => this.#restart());
    this.#calls = result.catch(() => undefined);
    return result;
  }

  async requireInstall(to: string, options: { readonly withWorker?: boolean } = {}): Promise<void> {
    await this.#requireAutomatic(to, options.withWorker === true);
  }

  async #requireAutomatic(to: string, withWorker: boolean): Promise<string | undefined> {
    const release = this.#release?.version === to ? this.#release : await this.#resolve(to);
    await this.#requireReadable({ ...release, version: to }, withWorker);
    await this.#requireNpmInstall(withWorker);
    return this.#requireSigned(to);
  }

  // why: ADR 0147 §1 and §4: the last check of an update, since it takes the longest, and still before a lease is refused or an event emitted. Answers the signed hash.
  async #requireSigned(to: string): Promise<string | undefined> {
    const { releaseCheck, role } = this.options;
    if (releaseCheck === null) return undefined;
    if (this.#signed?.version === to) return this.#signed.sha512;
    this.#refuseWhenStopped();
    const checked = await releaseCheck.check(to, this.#stopping.signal);
    this.#refuseWhenStopped();
    if (checked.outcome === "verified") {
      this.#signed = { version: to, sha512: checked.sha512 };
      return checked.sha512;
    }
    if (checked.outcome === "not-verified") {
      throw new DispatchError(
        "UPDATE_NOT_VERIFIED",
        `simlock ${to} is not proved to come from Simlock's own release workflow: ${checked.message}. Nothing changed.`,
      );
    }
    const run = role === "gateway" ? "simlock --gateway" : "simlock";
    throw new DispatchError(
      "UPDATE_RESOLVE_FAILED",
      `could not check who built simlock ${to}: ${checked.message}. If that daemon's machine cannot reach it, run ${run} config set update.verify false and ${run} daemon restart there. Nothing changed.`,
    );
  }

  // why: ADR 0147 §8: a release refuses to start on a part that is newer than it reads, so it is refused here, while this daemon still runs.
  async #requireReadable({ version, databases }: Release, withWorker: boolean): Promise<void> {
    if (databases === undefined) return;
    // why: with no worker running in this home, the files there are not the joined worker's, and the install check says so.
    const readWorker = withWorker && (await this.options.otherRoleRunning());
    const refusal = databaseRefusal(version, databases, await this.options.databases(readWorker));
    if (refusal !== undefined) throw new DispatchError("UPDATE_DATABASE_NEWER", refusal);
  }

  // why: a version put on disk by hand while this daemon ran is the operator's choice, and an automatic update would install an older release over it. It waits for a restart, so it is logged once and not at every tick. A file that cannot be read says nothing.
  async newerOnDisk(to: string): Promise<boolean> {
    const version = await this.#versionOnDisk();
    if (version === undefined || !isNewerVersion(version, to)) return false;
    if (this.#loggedOnDisk !== version) {
      this.#loggedOnDisk = version;
      this.options.logger.info(
        `simlock ${version} is installed and waits for a daemon restart, so the automatic update to ${to} does not start`,
      );
    }
    return true;
  }

  async #versionOnDisk(): Promise<string | undefined> {
    const { filesystem, packageRoot } = this.options;
    try {
      const contents = await filesystem.readFile(join(packageRoot, "package.json"));
      return packageSchema.safeParse(JSON.parse(contents)).data?.version;
    } catch {
      return undefined;
    }
  }

  autoState(): AutoUpdateRecord {
    return this.#auto;
  }

  // why: a gateway's rollout and a worker's `update.*` keep their keys in S1 and write through here, on the one copy this coordinator holds, so no write carries an older copy of a key the start or an attempt has since set; the copy is read from the disk once, before any call sees it.
  autoFile(): CoordinatedAutoFile {
    return {
      read: async () => {
        await this.#loadRaw();
        return this.#auto;
      },
      update: async (edit) => {
        await this.#loadRaw();
        const record = edit(this.#auto);
        await this.#storeAuto(record);
        return record;
      },
      peek: () => this.#auto,
    };
  }

  // why: S1 is read once at start; before that `autoState()` is empty, so a failed release would read as never tried. A run, a restart or an earlier daemon's updater in progress is an update already, and a second updater would replace its run.
  automaticReady(): boolean {
    return (
      this.#autoLoaded &&
      this.#run === undefined &&
      !this.#restarting &&
      this.#earlierUpdater === undefined
    );
  }

  // why: the caller already holds lease admission. A superseding run owns that hold, so only a cancelled attempt gives it back. The caller's policy can change while the install check or disk write is in flight.
  startAutomatic(
    to: string,
    canStart: () => boolean,
    options: { readonly withWorker?: boolean } = {},
  ): Promise<AutomaticStart> {
    const result = this.#calls.then(() =>
      this.#automatic(to, canStart, options.withWorker === true),
    );
    this.#calls = result.catch(() => undefined);
    return result;
  }

  async #automatic(
    to: string,
    stillWanted: () => boolean,
    withWorker: boolean,
  ): Promise<AutomaticStart> {
    const { clock, eventBus, version: from } = this.options;
    const canStart = (): boolean => !this.#stopped && stillWanted();
    if (this.#restarting) throw new DispatchError("DAEMON_STOPPING", "The daemon is restarting");
    if (this.#run !== undefined) return "superseded";
    if (!canStart()) return "cancelled";
    const startedAt = clock.now();
    const sha512 = await this.#requireAutomatic(to, withWorker);
    // why: the other role's updater holds the install too. A second one would end on its lock, and that would be remembered as this release failing.
    if ((await liveUpdater(this.options)) !== undefined) return "cancelled";
    if (!canStart()) return "cancelled";
    // why: a later start reads pending as a crash. Shutdown waits for the write and any cleanup, without waiting for the updater.
    let finishCommit!: () => void;
    this.#committing = new Promise<void>((resolve) => {
      finishCommit = resolve;
    });
    try {
      try {
        await this.#storeAuto({ ...this.#auto, pending: { from, to, at: startedAt } });
      } catch (error: unknown) {
        // why: nothing was launched, and a `pending` left in memory would reach the file with the next write of another key and read as a crash at the next start.
        await this.#dropPending().catch(() => undefined);
        throw error;
      }
      if (!canStart()) {
        await this.#dropPending();
        return "cancelled";
      }
    } finally {
      finishCommit();
    }
    const run: Run = {
      from,
      to,
      sha512,
      startedAt,
      automatic: true,
      ...(withWorker ? { withWorker } : {}),
      forced: false,
      stage: "waiting",
      leases: 0,
    };
    this.#run = run;
    this.#lastFailure = null;
    eventBus.emit(
      "daemon.update-started",
      { from, to, forced: false, automatic: true },
      "update-coordinator",
    );
    await this.#install(run);
    return "started";
  }

  async #restart(): Promise<void> {
    if (this.#run !== undefined || this.#shared !== undefined) {
      throw new DispatchError("DAEMON_UPDATING", "The daemon is updating");
    }
    if (this.#restarting) return;
    const fileProblem = await this.options.settings.fileProblem();
    if (fileProblem !== undefined) {
      throw new DispatchError(
        "BAD_REQUEST",
        `config.json does not load: ${withStop(fileProblem)} The daemon was not restarted.`,
      );
    }
    const { launcher, packageRoot, pid, role, simlockHome, logPath } = this.options;
    let updater: LaunchedUpdater;
    try {
      updater = await launcher.launch({
        entry: join(packageRoot, "dist", "updater", "main.js"),
        restart: true,
        role,
        pid,
        simlockHome,
        logPath,
      });
    } catch (error: unknown) {
      throw new DispatchError("INTERNAL", `The updater could not be started: ${describe(error)}`);
    }
    this.#restarting = true;
    // why: an updater that exits non-zero before the stop leaves this daemon running, so a later call may restart it; it is no update, so it shows in no update field and emits no event.
    void updater.exited.then((code) => {
      if (code !== 0) this.#restarting = false;
    });
  }

  #refuseWhenStopped(): void {
    if (this.#stopped) throw new DispatchError("DAEMON_STOPPING", "Daemon is stopping");
  }

  async #update(input: UpdateInput, refuseOlder: boolean): Promise<UpdateOutcome> {
    this.#refuseWhenStopped();
    if (this.#restarting) throw new DispatchError("DAEMON_STOPPING", "The daemon is restarting");
    const run = this.#run;
    if (run !== undefined) await this.#forceIfAsked(run, input);
    if (run !== undefined || this.#shared !== undefined) return this.#outcome(false, null);
    const { version } = this.options;
    const release = await this.#target(input.version, refuseOlder);
    const to = release.version;
    if (to === version || (input.version === undefined && !isNewerVersion(to, version))) {
      return { ...this.#outcome(false, to), upToDate: true };
    }
    await this.#requireReadable(release, false);
    await this.#requireNpmInstall(false);
    const sha512 = await this.#requireSigned(to);
    await this.#begin({ to, sha512, forced: input.force === true });
    return this.#outcome(true, to);
  }

  async #target(named: string | undefined, refuseOlder: boolean): Promise<Release> {
    if (named === undefined) return this.#resolve("latest");
    const { version } = this.options;
    const namesOlder = isNewerVersion(version, named);
    if (refuseOlder && namesOlder) throw this.#older(named, WORKER_REMEDY);
    const release = await this.#resolve(named);
    const to = release.version;
    // why: every caller compared the version it named, so an older one that npm gave for it was not asked for.
    if (!namesOlder && isNewerVersion(version, to)) {
      throw this.#older(to, `npm gave it for ${named}. Name the exact version.`);
    }
    return release;
  }

  #older(version: string, remedy: string): DispatchError {
    return new DispatchError(
      "UPDATE_DOWNGRADE",
      olderVersionMessage(version, this.options.version, remedy),
    );
  }

  async #forceIfAsked(run: Run, { force }: UpdateInput): Promise<void> {
    if (force !== true || run.stage !== "waiting") return;
    run.forced = true;
    await this.#install(run);
  }

  async #resolve(spec: string): Promise<Release> {
    const viewed = await this.options.npm.view(`simlock@${spec}`);
    if (!viewed.ok) {
      throw new DispatchError(
        "UPDATE_RESOLVE_FAILED",
        `could not resolve simlock@${spec}: ${viewed.message}`,
      );
    }
    this.#release = { version: viewed.output, databases: viewed.databases };
    return this.#release;
  }

  // why: ADR 0125 §10: the updater of a gateway that takes its worker with it is the one updater of the install, so the other role running is no refusal.
  async #requireNpmInstall(withWorker: boolean): Promise<void> {
    const { npm, filesystem, packageRoot, role, otherRoleRunning } = this.options;
    const install = await checkInstall({ npm, filesystem, packageRoot });
    if (!install.ok) {
      throw new DispatchError(
        "UPDATE_UNSUPPORTED_INSTALL",
        `simlock was not installed with npm i -g (found ${install.foundPath}). Update it by hand.`,
      );
    }
    // why: B27 (pending the maintainer): the updater takes the worker of this daemon's own SIMLOCK_HOME, so a joined worker of the same install that runs elsewhere gives no worker to take, and the update would start one here and leave that worker alone.
    if (withWorker && !(await otherRoleRunning())) {
      throw new DispatchError(
        "UPDATE_SHARED_INSTALL",
        `no worker daemon runs in ${this.options.simlockHome}, so the worker that shares this install is not the one this update would restart`,
      );
    }
    if (!withWorker && (await otherRoleRunning())) {
      const other = role === "worker" ? "gateway" : "worker";
      const flag = role === "worker" ? "--gateway " : "";
      throw new DispatchError(
        "UPDATE_SHARED_INSTALL",
        `the ${other} daemon of this user runs from the same install; stop it first with simlock ${flag}daemon stop`,
      );
    }
  }

  async #begin({ forced, sha512, to }: Pick<Run, "forced" | "sha512" | "to">): Promise<void> {
    const { clock, eventBus, version: from } = this.options;
    const leases = this.#leaseCount();
    const run: Run = {
      from,
      to,
      sha512,
      startedAt: clock.now(),
      automatic: false,
      forced,
      stage: "waiting",
      leases,
    };
    this.#run = run;
    this.#lastFailure = null;
    await this.options.leasing.holdForUpdate();
    // why: the last await before the updater may start, so it answers for a stop during any of them.
    this.#refuseWhenStopped();
    eventBus.emit(
      "daemon.update-started",
      { from, to, forced, automatic: false },
      "update-coordinator",
    );
    if (forced || leases === 0) await this.#install(run);
  }

  #leaseCount(): number {
    return this.options.registry.snapshot.leases.length;
  }

  async #leaseEnded(): Promise<void> {
    const run = this.#run;
    if (run?.stage !== "waiting") return;
    run.leases = this.#leaseCount();
    if (run.leases === 0) await this.#install(run);
  }

  #install(run: Run): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    run.stage = "installing";
    this.#installing = this.#launch(run);
    return this.#installing;
  }

  async #launch(run: Run): Promise<void> {
    let updater: LaunchedUpdater;
    try {
      updater = await this.options.launcher.launch({
        entry: join(this.options.packageRoot, "dist", "updater", "main.js"),
        from: run.from,
        to: run.to,
        ...(run.withWorker === true ? { withWorker: true } : {}),
        ...(run.sha512 === undefined ? {} : { sha512: run.sha512 }),
        role: this.options.role,
        pid: this.options.pid,
        simlockHome: this.options.simlockHome,
        logPath: this.options.logPath,
      });
    } catch (error: unknown) {
      if (this.#stopped) await this.#leaveFailure(run, describe(error));
      await this.#fail(run, "installing", describe(error));
      return;
    }
    void this.#follow(run, updater).catch((error: unknown) =>
      this.#fail(run, run.stage === "restarting" ? "restarting" : "installing", describe(error)),
    );
  }

  async #follow(run: Run, updater: LaunchedUpdater): Promise<void> {
    for await (const text of updater.lines) {
      const line = parseUpdaterLine(text);
      if (line === undefined) continue;
      if ("failed" in line) {
        await this.#fail(run, line.failed.stage, line.failed.message);
        // why: the updater leaves the same failure in the result file for a later daemon; the one that reported it here removes it, so none reports it again.
        if (!this.#stopped) await this.#removeResultFile(this.#lastFailure);
      } else if (this.#run === run) {
        run.stage = line.stage;
      }
    }
    const code = await updater.exited;
    if (code !== 0) {
      const stage = run.stage === "restarting" ? "restarting" : "installing";
      await this.#fail(run, stage, `the updater exited with code ${code ?? "none"}`);
    }
  }

  // why: the stop was told that the update goes on, so the next daemon says that it did not.
  async #leaveFailure({ from, to }: Run, message: string): Promise<void> {
    const { clock, dataDirectory, filesystem } = this.options;
    const failure = { from, to, stage: "installing", message, at: clock.now() };
    await filesystem
      .writeFileAtomic(join(dataDirectory, RESULT_FILE), JSON.stringify(failure), { mode: 0o600 })
      .catch(() => undefined);
  }

  // why: another updater may have left its own failure there, so only the file of this one goes.
  async #removeResultFile(reported: UpdateFailure | null): Promise<void> {
    const { filesystem, dataDirectory } = this.options;
    const path = join(dataDirectory, RESULT_FILE);
    try {
      const written = parseResultFile(await filesystem.readFile(path));
      const same = (["stage", "from", "to", "message"] as const).every(
        (key) => written?.[key] === reported?.[key],
      );
      if (same) await filesystem.rm(path);
    } catch {
      return;
    }
  }

  // why: the first failure of a run wins; a failed line is followed by the non-zero exit that reports the same failure. A failed write of `auto-update.json` is logged and keeps neither the hold nor the event back. A stopping daemon reports none: its status is gone in a moment, and the next daemon reads the result file.
  async #fail(run: Run, stage: UpdateFailure["stage"], message: string): Promise<void> {
    if (this.#run !== run || this.#stopped) return;
    const { from, to } = run;
    this.#run = undefined;
    this.#lastFailure = {
      stage,
      from,
      to,
      message: message.slice(0, MESSAGE_MAX),
      at: this.options.clock.now(),
    };
    if (run.automatic) {
      const { pending: _dropped, ...kept } = this.#auto;
      try {
        await this.#storeAuto({ ...kept, failed: { from, to, stage, at: this.#lastFailure.at } });
      } catch (error: unknown) {
        this.options.logger.warn("Could not write auto-update.json", { message: describe(error) });
      }
    }
    await this.options.leasing.releaseUpdateHold();
    this.options.eventBus.emit(
      "daemon.update-failed",
      { stage, from, to, message: this.#lastFailure.message },
      "update-coordinator",
    );
  }

  // why: an updater an earlier daemon started may still install; it is looked for before the files are read, so a failure it writes in between is not missed.
  async readResultFile(): Promise<void> {
    const updater = await liveUpdater(this.options);
    if (updater !== undefined && this.#startsThisDaemon(updater)) this.#earlierUpdater = updater;
    if (this.#earlierUpdater?.role === "gateway" && this.options.role === "worker") {
      await this.#holdForShared(this.#earlierUpdater);
    }
    await this.#settleEarlierUpdate();
  }

  #startsThisDaemon({ role, withWorker }: LiveUpdater): boolean {
    return role === this.options.role || (this.options.role === "worker" && withWorker === true);
  }

  // why: ADR 0125 §10: that updater starts this worker before its gateway, and puts the database from before the update back when the gateway does not start: a lease granted meanwhile would be gone and its device nobody's. No request runs before the start has read this. The gateway reads it as an update, so its requests wait and are walked again once it is over.
  async #holdForShared({ from = this.options.version, to }: LiveUpdater): Promise<void> {
    await this.options.leasing.holdForUpdate();
    const startedAt = this.options.clock.now();
    this.#shared = { stage: "restarting", from, to, forced: false, startedAt };
  }

  async #endShared(): Promise<void> {
    if (this.#shared === undefined) return;
    this.#shared = undefined;
    await this.options.leasing.releaseUpdateHold();
  }

  #sharedOverdue(): boolean {
    const startedAt = this.#shared?.startedAt;
    return (
      startedAt !== undefined && this.options.clock.now() - startedAt >= SHARED_UPDATE_LIMIT_MS
    );
  }

  // why: a stop before `installing` ends the update; from there on the update outlives the daemon, so the stop waits for a launch under way. An automatic attempt's write of `pending` ends first, or the next start would read it as a crash.
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopping.abort();
    if (this.#poll !== undefined) this.options.clock.cancel(this.#poll);
    await this.#committing;
    await this.#installing?.catch(() => undefined);
  }

  // why: that updater reports on the pipe of a daemon that is gone, so its failure is read from the file once it has ended.
  #awaitEarlierUpdater(earlier: LiveUpdater): void {
    if (this.#stopped) return;
    this.#poll = this.options.clock.setTimer(UPDATER_POLL_MS, () => {
      void this.#readAfter(earlier).catch(() => undefined);
    });
  }

  async #readAfter(earlier: LiveUpdater): Promise<void> {
    if ((await liveUpdater(this.options))?.pid === earlier.pid) {
      this.#awaitEarlierUpdater(earlier);
      if (this.#sharedOverdue()) await this.#endShared();
      return;
    }
    if (this.#stopped) return;
    this.#earlierUpdater = undefined;
    await this.#endShared();
    await this.#settleEarlierUpdate();
    this.#announceFailure();
  }

  // why: S1 is read even when the result file cannot be, so a failed release is still remembered; the result file's problem is thrown after.
  async #settleEarlierUpdate(): Promise<void> {
    let problem: unknown;
    try {
      await this.#takeResultFile();
    } catch (error: unknown) {
      problem = error;
    }
    await this.#reconcileAutoFile();
    if (problem !== undefined) throw problem;
  }

  // why: memory takes each record at once, in call order, so the file must end on the last one: two writes in flight finish in either order on a disk, and the one that lands last wins there.
  async #storeAuto(record: AutoUpdateRecord): Promise<void> {
    this.#auto = record;
    this.#stores += 1;
    await this.#persist(record);
  }

  #persist(record: AutoUpdateRecord): Promise<void> {
    const written = this.#writes.then(() => this.#autoFile.write(record));
    this.#writes = written.catch(() => undefined);
    return written;
  }

  async #dropPending(): Promise<void> {
    const { pending: _dropped, ...kept } = this.#auto;
    await this.#storeAuto(kept);
  }

  async #takeResultFile(): Promise<void> {
    const { filesystem, dataDirectory } = this.options;
    const path = join(dataDirectory, RESULT_FILE);
    let contents: string;
    try {
      contents = await filesystem.readFile(path);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    await filesystem.rm(path);
    const failure = parseResultFile(contents);
    if (failure === undefined) return;
    this.#lastFailure = failure;
    this.#unannounced = failure;
  }

  // why: S1's `pending` was written just before the launch, so a start finds the update done (`to` runs) or lost (`from` runs).
  async #reconcileAutoFile(): Promise<void> {
    try {
      await this.#reconcileAutoRecord();
    } finally {
      // why: an attempt's `pending` must not be overwritten by this write, so the automatic update waits for it, and still starts when it throws.
      this.#autoLoaded = true;
    }
  }

  // why: the first read of the file, memoized: it waits for the writes already queued and gives the copy its first value, and a store that came first (none can: each waits for this) would stand over it.
  #loadRaw(): Promise<void> {
    this.#raw ??= this.#writes.then(async () => {
      const read = await this.#autoFile.read();
      if (this.#stores === 0) this.#auto = read;
    });
    return this.#raw;
  }

  async #reconcileAutoRecord(): Promise<void> {
    await this.#loadRaw();
    const { pending, ...record } = this.#auto;
    // why: S1: a start on a version other than `failed.from` is a later update by hand or a rollback, so the release that failed gets another try. One nobody could prove gets it once `update.verify` is off too.
    const { failed } = record;
    const unchecked = failed?.notVerified === true && this.options.releaseCheck === null;
    const stale = unchecked || (failed !== undefined && failed.from !== this.options.version);
    const kept = stale ? omitFailed(record) : record;
    this.#auto = this.#settlePending(kept, pending);
    if (stale || pending !== undefined) await this.#persist(this.#auto);
  }

  #settlePending(kept: AutoUpdateRecord, pending: AutoUpdateRecord["pending"]): AutoUpdateRecord {
    if (pending === undefined) return kept;
    const { from, to } = pending;
    const at = this.options.clock.now();
    if (to !== this.options.version && from !== this.options.version) return kept;
    // why: until its updater ends the update is neither done nor lost: `from` may run again during the install, and a `to` the updater does not accept is rolled back, whose start of `from` must still find `pending` and remember the failure, or it would launch the same release again and again.
    if (this.#earlierUpdater !== undefined) return { ...kept, pending };
    if (to === this.options.version) return { ...kept, lastUpdate: { from, to, at } };
    // why: a rollback's updater still runs when `from` starts and takes the result file, so by the time the update settles only the recorded failure names the stage.
    const known = this.#lastFailure;
    const stage = known?.from === from && known.to === to ? known.stage : "installing";
    return { ...kept, failed: { from, to, stage, at } };
  }

  // why: the failure is set while the daemon converges but announced only once the daemon serves, because a subscriber's `events.subscribe` is parked until then and would miss it.
  announceResultFile(): void {
    this.#announceFailure();
    if (this.#earlierUpdater !== undefined) this.#awaitEarlierUpdater(this.#earlierUpdater);
  }

  #announceFailure(): void {
    const failure = this.#unannounced;
    if (failure === undefined) return;
    this.#unannounced = undefined;
    const { stage, from, to, message } = failure;
    this.options.eventBus.emit(
      "daemon.update-failed",
      { stage, from, to, message },
      "update-coordinator",
    );
  }

  #outcome(started: boolean, resolved: string | null): UpdateOutcome {
    return { ...this.state(), started, upToDate: false, resolved };
  }
}

function omitFailed(record: AutoUpdateRecord): AutoUpdateRecord {
  const { failed: _dropped, ...kept } = record;
  return kept;
}

// why: the file is on disk and the updater wrote it, but a stale or damaged one must not stop the daemon from starting, so it is read as untrusted and the message cut to the bound.
function parseResultFile(contents: string): UpdateFailure | undefined {
  try {
    const value = JSON.parse(contents) as Record<string, unknown>;
    if (typeof value.message === "string") value.message = value.message.slice(0, MESSAGE_MAX);
    const parsed = updateFailureSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function createUpdateCoordinator(options: UpdateCoordinatorOptions): UpdateCoordinator {
  return new Coordinator(options);
}
