import { join } from "node:path";

import { z } from "zod";

import type { EventBus } from "../bus/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import { updateFailureSchema, type UpdateFailure, type UpdateState } from "../contract/index.js";
import type { UpdateHold } from "../leasing/index.js";
import { checkInstall, liveUpdater, type LiveUpdater } from "../updater/index.js";
import { DispatchError } from "../dispatch/index.js";
import type { Settings } from "./settings.js";
import { isMissingPathError, type Filesystem } from "../ports/filesystem/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type {
  DaemonRole,
  LaunchedUpdater,
  NpmCli,
  UpdaterLauncher,
} from "../ports/service/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";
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

export interface UpdateCoordinator {
  request(input: UpdateInput): Promise<UpdateOutcome>;
  state(): UpdateProgress;
  restart(): Promise<void>;
  readResultFile(): Promise<void>;
  announceResultFile(): void;
  stop(): Promise<void>;
}

export interface UpdateCoordinatorOptions {
  readonly npm: NpmCli;
  readonly latestVersion: () => string | null;
  readonly launcher: UpdaterLauncher;
  readonly settings: Pick<Settings, "fileProblem">;
  readonly leasing: UpdateHold;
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
const RESULT_FILE = "update-result.json";
const UPDATER_POLL_MS = 2_000;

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
  #stopped = false;
  #earlierUpdater: LiveUpdater | undefined;
  #poll: TimerHandle | undefined;
  #installing: Promise<void> | undefined;

  constructor(private readonly options: UpdateCoordinatorOptions) {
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

  #refuseWhenStopped(): void {
    if (this.#stopped) throw new DispatchError("DAEMON_STOPPING", "Daemon is stopping");
  }

  async #update(input: UpdateInput): Promise<UpdateOutcome> {
    this.#refuseWhenStopped();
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
    await this.#requireNpmInstall();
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

  async #requireNpmInstall(): Promise<void> {
    const { npm, filesystem, packageRoot, role, otherRoleRunning } = this.options;
    const install = await checkInstall({ npm, filesystem, packageRoot });
    if (!install.ok) {
      throw new DispatchError(
        "UPDATE_UNSUPPORTED_INSTALL",
        `simlock was not installed with npm i -g (found ${install.foundPath}). Update it by hand.`,
      );
    }
    if (await otherRoleRunning()) {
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
    const run: Run = { from, to, startedAt: clock.now(), forced, stage: "waiting", leases };
    this.#run = run;
    this.#lastFailure = null;
    await this.options.leasing.holdForUpdate();
    // why: the last await before the updater may start, so it answers for a stop during any of them.
    this.#refuseWhenStopped();
    eventBus.emit("daemon.update-started", { from, to, forced }, "update-coordinator");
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

  // why: the first failure of a run wins; a failed line is followed by the non-zero exit that reports the same failure. A stopping daemon reports none: its status is gone in a moment, and the next daemon reads the result file.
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
    await this.options.leasing.releaseUpdateHold();
    this.options.eventBus.emit(
      "daemon.update-failed",
      { stage, from, to, message: this.#lastFailure.message },
      "update-coordinator",
    );
  }

  // why: an updater an earlier daemon started may still install; it is looked for before the file is read, so a failure it writes in between is not missed.
  async readResultFile(): Promise<void> {
    const updater = await liveUpdater(this.options);
    if (updater?.role === this.options.role) this.#earlierUpdater = updater;
    await this.#takeResultFile();
  }

  // why: a stop before `installing` ends the update; from there on the update outlives the daemon, so the stop waits for a launch under way.
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#poll !== undefined) this.options.clock.cancel(this.#poll);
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
      return;
    }
    if (this.#stopped) return;
    await this.#takeResultFile();
    this.#announceFailure();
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
