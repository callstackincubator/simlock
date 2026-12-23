import { join } from "node:path";

import { z } from "zod";

import type { EventBus } from "../bus/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import { updateFailureSchema, type UpdateFailure, type UpdateState } from "../contract/index.js";
import type { UpdateHold } from "../leasing/index.js";
import { checkInstall } from "../updater/index.js";
import { DispatchError } from "../dispatch/index.js";
import {
  createAutoUpdateFile,
  type AutoUpdateFile,
  type AutoUpdateRecord,
} from "./auto-update-state.js";
import type { Settings } from "./settings.js";
import { isMissingPathError, type Filesystem } from "../ports/filesystem/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type {
  DaemonRole,
  LaunchedUpdater,
  NpmCli,
  UpdaterLauncher,
} from "../ports/service/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";

export interface UpdateInput {
  readonly version?: string | undefined;
  readonly force?: boolean | undefined;
  readonly query?: boolean | undefined;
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

/** why: S1 as the daemon's one copy: a read is the copy in memory once the file was read, a write takes memory at once and reaches the disk in call order, and `update` reads and replaces the copy in one turn, so no call lands between another's read and write. `peek` is the copy as it is now, empty until the first read ends. */
export interface CoordinatedAutoFile extends AutoUpdateFile {
  update(edit: (record: AutoUpdateRecord) => AutoUpdateRecord): Promise<AutoUpdateRecord>;
  peek(): AutoUpdateRecord;
}

type AutomaticStart = "started" | "superseded" | "cancelled";

export interface UpdateCoordinator {
  request(input: UpdateInput): Promise<UpdateOutcome>;
  state(): UpdateProgress;
  restart(): Promise<void>;
  requireInstall(options?: { readonly withWorker?: boolean }): Promise<void>;
  autoState(): AutoUpdateRecord;
  autoFile(): CoordinatedAutoFile;
  automaticReady(): boolean;
  startAutomatic(
    to: string,
    canStart: () => boolean,
    options?: { readonly withWorker?: boolean },
  ): Promise<AutomaticStart>;
  settleAutomatic(): Promise<void>;
  readResultFile(): Promise<void>;
  announceResultFile(): void;
}

export interface UpdateCoordinatorOptions {
  readonly npm: NpmCli;
  readonly latestVersion: () => string | null;
  readonly launcher: UpdaterLauncher;
  readonly settings: Pick<Settings, "fileProblem">;
  readonly leasing: UpdateHold;
  readonly logger: Logger;
  readonly registry: { readonly snapshot: { readonly leases: readonly unknown[] } };
  readonly eventBus: Pick<EventBus, "emit" | "subscribe">;
  readonly clock: Clock;
  readonly filesystem: Filesystem;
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
const RESULT_FILE = "update-result.json";

// why: a line on the updater's pipe is wire input, so only these two shapes are read and anything else is dropped.
const updaterLineSchema = z.union([
  z.object({ stage: z.enum(["installing", "restarting"]) }),
  z.object({
    failed: z.object({ stage: z.enum(["installing", "restarting"]), message: z.string() }),
  }),
]);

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

interface Run {
  readonly from: string;
  readonly to: string;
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
  #auto: AutoUpdateRecord = {};
  #writes: Promise<void> = Promise.resolve();
  #autoLoaded = false;
  #stores = 0;
  #raw: Promise<void> | undefined;
  #committing: Promise<void> = Promise.resolve();
  readonly #autoFile: AutoUpdateFile;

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
      update: this.#run === undefined ? null : stateOf(this.#run),
      lastUpdateFailure: this.#lastFailure,
      latestVersion: this.options.latestVersion(),
    };
  }

  // why: a call that arrives while another resolves the version waits for it, so two calls never start two updates; a query never waits.
  request(input: UpdateInput): Promise<UpdateOutcome> {
    if (input.query === true) return Promise.resolve(this.#outcome(false, null));
    const result = this.#calls.then(() => this.#update(input));
    this.#calls = result.catch(() => undefined);
    return result;
  }

  // why: ADR 0099 §6: the restart is not an update, so it sets no run and emits no update event; it shares the chain so an update call already resolving its version ends first.
  restart(): Promise<void> {
    const result = this.#calls.then(() => this.#restart());
    this.#calls = result.catch(() => undefined);
    return result;
  }

  requireInstall(options: { readonly withWorker?: boolean } = {}): Promise<void> {
    return this.#requireNpmInstall(options.withWorker === true);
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
      write: async (record) => {
        await this.#loadRaw();
        await this.#storeAuto(record);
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

  // why: S1 is read once at start; before that `autoState()` is empty, so a failed release would read as never tried. A run or a restart in progress is an update already, and a second updater would replace its run.
  automaticReady(): boolean {
    return this.#autoLoaded && this.#run === undefined && !this.#restarting;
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
    canStart: () => boolean,
    withWorker: boolean,
  ): Promise<AutomaticStart> {
    const { clock, eventBus, version: from } = this.options;
    if (this.#restarting) throw new DispatchError("DAEMON_STOPPING", "The daemon is restarting");
    if (this.#run !== undefined) return "superseded";
    if (!canStart()) return "cancelled";
    const startedAt = clock.now();
    await this.#requireNpmInstall(withWorker);
    if (!canStart()) return "cancelled";
    // why: a later start reads pending as a crash. Shutdown waits for the write and any cleanup, without waiting for the updater.
    let finishCommit!: () => void;
    this.#committing = new Promise<void>((resolve) => {
      finishCommit = resolve;
    });
    try {
      await this.#storeAuto({ ...this.#auto, pending: { from, to, at: startedAt } });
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

  settleAutomatic(): Promise<void> {
    return this.#committing;
  }

  async #restart(): Promise<void> {
    if (this.#run !== undefined) {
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

  async #update(input: UpdateInput): Promise<UpdateOutcome> {
    if (this.#restarting) throw new DispatchError("DAEMON_STOPPING", "The daemon is restarting");
    const run = this.#run;
    if (run !== undefined) {
      if (input.force === true && run.stage === "waiting") {
        run.forced = true;
        await this.#install(run);
      }
      return this.#outcome(false, null);
    }
    const to = await this.#resolve(input.version ?? "latest");
    const { version } = this.options;
    if (to === version || (input.version === undefined && !isNewerVersion(to, version))) {
      return { ...this.#outcome(false, to), upToDate: true };
    }
    await this.#requireNpmInstall(false);
    await this.#begin(to, input.force === true);
    return this.#outcome(true, to);
  }

  async #resolve(spec: string): Promise<string> {
    const viewed = await this.options.npm.view(`simlock@${spec}`);
    if (!viewed.ok) {
      throw new DispatchError(
        "UPDATE_RESOLVE_FAILED",
        `could not resolve simlock@${spec}: ${viewed.message}`,
      );
    }
    return viewed.output;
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

  async #begin(to: string, forced: boolean): Promise<void> {
    const { clock, eventBus, version: from } = this.options;
    const leases = this.#leaseCount();
    const run: Run = {
      from,
      to,
      startedAt: clock.now(),
      automatic: false,
      forced,
      stage: "waiting",
      leases,
    };
    this.#run = run;
    this.#lastFailure = null;
    await this.options.leasing.holdForUpdate();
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

  async #install(run: Run): Promise<void> {
    run.stage = "installing";
    let updater: LaunchedUpdater;
    try {
      updater = await this.options.launcher.launch({
        entry: join(this.options.packageRoot, "dist", "updater", "main.js"),
        from: run.from,
        to: run.to,
        ...(run.withWorker === true ? { withWorker: true } : {}),
        role: this.options.role,
        pid: this.options.pid,
        simlockHome: this.options.simlockHome,
        logPath: this.options.logPath,
      });
    } catch (error: unknown) {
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

  // why: the first failure of a run wins; a failed line is followed by the non-zero exit that reports the same failure. A failed write of `auto-update.json` is logged and keeps neither the hold nor the event back.
  async #fail(run: Run, stage: UpdateFailure["stage"], message: string): Promise<void> {
    if (this.#run !== run) return;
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

  // why: S1 is read even when the result file cannot be, so a failed release is still remembered; the result file's problem is thrown after.
  async readResultFile(): Promise<void> {
    let failure: UpdateFailure | undefined;
    let problem: unknown;
    try {
      failure = await this.#readFailure();
    } catch (error: unknown) {
      problem = error;
    }
    await this.#reconcileAutoFile(failure);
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

  async #readFailure(): Promise<UpdateFailure | undefined> {
    const { filesystem, dataDirectory } = this.options;
    const path = join(dataDirectory, RESULT_FILE);
    let contents: string;
    try {
      contents = await filesystem.readFile(path);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return undefined;
      throw error;
    }
    await filesystem.rm(path);
    const failure = parseResultFile(contents);
    if (failure === undefined) return undefined;
    this.#lastFailure = failure;
    this.#unannounced = failure;
    return failure;
  }

  // why: S1's `pending` was written just before the launch, so a start finds the update done (`to` runs) or lost (`from` runs).
  async #reconcileAutoFile(failure: UpdateFailure | undefined): Promise<void> {
    try {
      await this.#reconcileAutoRecord(failure);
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

  async #reconcileAutoRecord(failure: UpdateFailure | undefined): Promise<void> {
    await this.#loadRaw();
    const { pending, ...record } = this.#auto;
    // why: S1: a start on a version other than `failed.from` is a later update by hand or a rollback, so the release that failed gets another try.
    const stale = record.failed !== undefined && record.failed.from !== this.options.version;
    const kept = stale ? omitFailed(record) : record;
    this.#auto = kept;
    if (pending === undefined) {
      if (stale) await this.#persist(kept);
      return;
    }
    const { from, to } = pending;
    const at = this.options.clock.now();
    if (to === this.options.version) {
      this.#auto = { ...kept, lastUpdate: { from, to, at } };
    } else if (from === this.options.version) {
      this.#auto = { ...kept, failed: { from, to, stage: failure?.stage ?? "installing", at } };
    }
    await this.#persist(this.#auto);
  }

  // why: the failure is set while the daemon converges but announced only once the daemon serves, because a subscriber's `events.subscribe` is parked until then and would miss it.
  announceResultFile(): void {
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
