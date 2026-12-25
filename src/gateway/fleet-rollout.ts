import type { EventBus } from "../bus/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import type { AutoUpdateStatus, UpdateStatus } from "../contract/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import { isUplinkLost, type WorkerDirectory } from "./fleet-ports.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import type { GatewayWorkerClient } from "./worker-client.js";
import type { WorkerRegistry, WorkerView } from "./worker-registry.js";

/** why: `connected` clears a view's health and its first status read sets it with the host, so a view without health has not been read this session and its install is not known: the rollout neither counts, holds nor sends it an update, and the gateway's own update waits for it. A worker one release older sends no install and is read like any other, so it counts from its first read on. */
const statusRead = (view: WorkerView): boolean => view.health !== undefined;

/** why: the versions the daily check counts, one reading with the rollout's `isCounted` for the part that is the same: a worker whose install is known and is not the gateway's, connected and not drained. */
export function countedVersions(views: readonly WorkerView[], gatewayInstall: string): string[] {
  return views
    .filter(
      (view) =>
        view.connection === "connected" &&
        statusRead(view) &&
        !view.drained &&
        view.host?.install !== gatewayInstall,
    )
    .flatMap((view) => (view.version === undefined ? [] : [view.version]));
}

export type SkipReason = NonNullable<AutoUpdateStatus["lastSkip"]>["reason"];
export type FleetHalt = NonNullable<AutoUpdateStatus["halted"]>;

/** why: S1 (`auto-update.json`) is the daemon's file; the gateway sees only the keys the rollout owns and carries every other key through a write. */
export interface FleetRolloutRecord {
  readonly announced?: string | undefined;
  readonly halted?: FleetHalt | undefined;
  readonly failed?:
    | { readonly from: string; readonly to: string; readonly stage: string }
    | undefined;
  readonly lastUpdate?: { readonly to: string } | undefined;
  readonly now?: { readonly at: number } | undefined;
  readonly paused?: true | undefined;
  readonly pending?: { readonly from: string; readonly to: string } | undefined;
  readonly [key: string]: unknown;
}

export interface FleetRolloutFile {
  read(): Promise<FleetRolloutRecord>;
  /** why: the daemon's copy of S1, read and replaced in one turn, so no write of its own lands between the read and the write and is lost. */
  update(edit: (record: FleetRolloutRecord) => FleetRolloutRecord): Promise<FleetRolloutRecord>;
  /** why: the daemon's copy of S1 as it is now, which a status asked for before the first tick reads in place of the rollout's own record. */
  peek?(): FleetRolloutRecord;
}

/** why: the daily check's step (I12), kept with the pick; a tick never runs npm. */
export type FleetStep =
  | {
      readonly ok: true;
      readonly to: string | null;
      readonly blocked?: string;
      readonly oldestWorker?: string;
      /** why: set when the daily check ran with no counted worker, so a worker that connected since is served by the nearer release that serves the gateway's own (ADR 0125 §6). */
      readonly nearer?: { readonly to: string; readonly oldestWorker: string };
    }
  | { readonly ok: false; readonly message: string };

/** why: the gateway's own update runs in the daemon's coordinator; the composition hands the rollout this narrow seam. */
export interface GatewayOwnUpdate {
  ready(): boolean;
  requireInstall(to: string, options?: { readonly withWorker?: boolean }): Promise<void>;
  /** why: true when a release newer than `to` waits on the disk for a restart, which an automatic update would undo. */
  newerOnDisk(to: string): Promise<boolean>;
  /** why: `canStart` is the rollout's own open check (window and S1's `now`); the coordinator reads it again after its install check and its pending write, and answers "cancelled" when it is false. */
  start(
    to: string,
    options?: { readonly withWorker?: boolean; readonly canStart?: () => boolean },
  ): Promise<unknown>;
}

export interface FleetRolloutOptions {
  readonly clock: Clock;
  readonly coordinator: Pick<
    FleetLeaseCoordinator,
    "refuseQueuing" | "waitingRequests" | "worksOn"
  >;
  readonly directory: Pick<WorkerDirectory, "target">;
  readonly eventBus: Pick<EventBus, "emit" | "subscribe">;
  readonly file: FleetRolloutFile;
  /** why: the gateway's own install id (I7); a worker reporting the same one shares its install. */
  readonly install?: string | undefined;
  readonly localMinuteOfDay: (epochMs: number) => number;
  readonly window: () => string | undefined;
  /** why: the window grammar lives in the daemon (the gateway imports nothing from it), so the composition hands the rollout the one reader. */
  readonly inWindow: (window: string | undefined, localMinute: number) => boolean;
  readonly maxUnavailable: number;
  /** why: when this gateway started; workers reconnect one by one, and the 10-minute soak restarts from here (ADR 0125 §7). */
  readonly startedAt: number;
  readonly step: () => FleetStep | null;
  readonly update: GatewayOwnUpdate;
  readonly version: string;
  readonly workers: Pick<
    WorkerRegistry,
    "setHeld" | "setRestarting" | "setSkip" | "view" | "views"
  >;
}

export interface FleetRolloutStatus {
  readonly halted: FleetHalt | null;
  readonly held: ReadonlyArray<{ readonly workerId: string; readonly at: number }>;
  readonly lastSkip: AutoUpdateStatus["lastSkip"];
  readonly paused: boolean;
  /** why: S2 (ADR 0125 §7): when the first worker came back on the gateway's release, null until one has. */
  readonly firstBackAt: number | null;
  /** why: the count of workers sent this release, which `fleet.update-finished` reports. */
  readonly sentCount: number;
  /** why: the sent workers still watched, with when each was sent and when it was first seen back. */
  readonly sent: ReadonlyArray<{
    readonly workerId: string;
    readonly at: number;
    readonly backAt: number | null;
  }>;
  readonly skipped: ReadonlyArray<{ readonly workerId: string; readonly reason: SkipReason }>;
}

export interface FleetRollout {
  now(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  report(): NonNullable<UpdateStatus["rollout"]>;
  status(): FleetRolloutStatus;
  /** why: the daemon's stop began: a tick still awaiting a worker's call starts nothing more, and no later tick runs. */
  stop(): void;
  tick(): Promise<void>;
}

/** why: a resume also drops `failed`, or the next tick would read it as a new failure and halt again (S1); it works with no rollout, so a halt is always clearable. */
export async function clearHalt(file: FleetRolloutFile): Promise<FleetRolloutRecord> {
  return file.update(({ halted: _halted, paused: _paused, failed: _failed, ...kept }) => kept);
}

function leaseCount(view: WorkerView): number {
  return view.leases?.length ?? 0;
}

/** why: idle is no lease and no lease request waiting (ADR 0125 §7), a device booting for one included. A view that was not read, or that says `starting`, lists neither, which is not the same as none. */
function viewIsIdle(view: WorkerView): boolean {
  return (
    view.health !== undefined &&
    view.health !== "starting" &&
    leaseCount(view) === 0 &&
    (view.waiting?.length ?? 0) === 0
  );
}

/** why: a worker that took its update and still waits for a lease to end has begun no restart; the last view of a disconnected one says nothing. */
function waitsForLease(view: WorkerView | undefined): boolean {
  return view?.connection !== "disconnected" && view?.update?.stage === "waiting";
}

/** why: `since` is when the worker's 30 minutes to come back began: the send, or the end of its wait for a lease. `lostAt` is when the uplink was lost under the update call: whether the worker took the update is not known until it is read again, so it keeps its slot and its health deadline meanwhile. */
interface SentEntry {
  readonly at: number;
  since: number;
  waits?: boolean;
  backAt?: number;
  lostAt?: number;
}

type OwnUpdate = "started" | "waiting" | "skipped";

const SOAK_MS = 10 * 60_000;
const IDLE_WAIT_MS = 30 * 60_000;
const HEALTH_MS = 30 * 60_000;
// why: above the worker's own npm `view` and `root -g` (30 s each), as `worker.update`'s bound is; at it the call counts as sent and the next tick reads the view (ADR 0125, I6).
const UPDATE_BOUND_MS = 90_000;
// why: the worker answers from memory, so one that takes longer is not idle for the updater; past it the hold it may still take is given back.
const HOLD_BOUND_MS = 10_000;
const MESSAGE_MAX = 2000;
// why: the bounds of `update.status`'s answer (`updateStatusOutputSchema`).
const VERSION_MAX = 64;
const LABEL_MAX = 128;
const NOW_MS = 24 * 60 * 60_000;
const SKIPPING_CODES: Readonly<Record<string, SkipReason>> = {
  UPDATE_UNSUPPORTED_INSTALL: "unsupported-install",
  UPDATE_SHARED_INSTALL: "shared-install",
  UPDATE_RESOLVE_FAILED: "resolve-failed",
  // why: ADR 0147 §8: what one machine's files hold says nothing about the release or the other workers, and a halt would come back after every resume.
  UPDATE_DATABASE_NEWER: "database-newer",
  // why: ADR 0142 §8: the worker already runs a newer release than its view says, so nothing failed and its next read shows it ahead.
  UPDATE_DOWNGRADE: "workers-behind",
};

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function byLeasesThenId(left: WorkerView, right: WorkerView): number {
  return leaseCount(left) - leaseCount(right) || left.id.localeCompare(right.id);
}

export function createFleetRollout(options: FleetRolloutOptions): FleetRollout {
  const { clock, directory, eventBus, file, maxUnavailable, version, workers } = options;
  let lastMinute: number | null = null;
  let wasOpen = false;
  // why: a round is one window, or one local day with no window; what was skipped in it is tried again in the next (ADR 0125 §7). What `now` skipped outside the window is tried again when the window opens, so its opening begins a round as its end does.
  const roundChanged = (): boolean => {
    const minute = options.localMinuteOfDay(clock.now());
    const open = options.inWindow(options.window(), minute);
    const changed =
      options.window() === undefined
        ? lastMinute !== null && minute < lastMinute
        : wasOpen !== open;
    lastMinute = minute;
    wasOpen = open;
    return changed;
  };
  let record: FleetRolloutRecord | undefined;
  // why: what S1 holds now: the daemon's copy once it has one, so a status asked for after a restart shows a pause or a halt before the first tick has read the file into `record`.
  const stored = (): FleetRolloutRecord | undefined => file.peek?.() ?? record;
  // why: pause, resume and now each read S1, change it and write it; one at a time they leave what the calls made in their order, while two overlapping would each write from a read the other has since outdated.
  let edits: Promise<unknown> = Promise.resolve();
  const serially = (edit: () => Promise<void>): Promise<void> => {
    const run = edits.then(edit);
    edits = run.catch(() => undefined);
    return run;
  };
  // why: one view change can hand the worker a queued request before this tick reads its view, so what the gateway itself has open there counts too.
  const isIdle = (view: WorkerView): boolean =>
    viewIsIdle(view) && !options.coordinator.worksOn(view.id);
  const held = new Map<string, number>();
  const skipped = new Map<string, SkipReason>();
  // why: the worker's own status never says it was skipped, so the gateway shows the skip on its view, for the console's version line.
  const skipWorker = (id: string, reason: SkipReason, message: string, to = version): void => {
    skipped.set(id, reason);
    workers.setSkip(id, { to, reason, message: message.slice(0, MESSAGE_MAX), at: clock.now() });
  };
  const sent = new Map<string, SentEntry>();
  const everSent = new Set<string>();
  // why: since when each worker now on the gateway's release has been back without a break: a canary that failed leaves it, so the next one is waited for in full (ADR 0125 §7).
  const backSince = new Map<string, number>();
  const observeBack = (): void => {
    const views = new Map(workers.views().map((view) => [view.id, view]));
    for (const id of backSince.keys()) if (!isBack(views.get(id))) backSince.delete(id);
    for (const view of views.values()) {
      if (isBack(view) && !backSince.has(view.id)) backSince.set(view.id, clock.now());
    }
  };
  // why: a worker an operator removed is not on any list, so no deadline of its update halts the rollout for it; when it joins again, a failure it reports of that update still does.
  const removedSent = new Map<string, number>();
  const unsubscribeRemoved = eventBus.subscribe("worker.removed", ({ payload }) => {
    const entry = sent.get(payload.workerId);
    if (entry === undefined || payload.reason !== "operator") return;
    sent.delete(payload.workerId);
    giveUpRestart(payload.workerId);
    removedSent.set(payload.workerId, entry.at);
  });
  // why: since when each worker has been expected back from its restart; past its 30 minutes a request no longer waits for it, halted or paused too.
  const restartingSince = new Map<string, number>();
  const expectRestart = (id: string): void => {
    restartingSince.set(id, clock.now());
    workers.setRestarting(id, version);
  };
  const giveUpRestart = (id: string): void => {
    if (restartingSince.delete(id)) workers.setRestarting(id, undefined);
  };
  const showWait = (id: string, entry: SentEntry, waits: boolean): void => {
    // why: once, so the skip keeps the time it began.
    if (waits && clock.now() - entry.at >= IDLE_WAIT_MS && !skipped.has(id)) {
      skipWorker(id, "busy", `worker ${id} has its update and waits for a lease to end`);
    }
    if (!waits && entry.waits === true && skipped.delete(id)) workers.setSkip(id, null);
  };
  // why: how long a lease lasts is no health failure, so the 30 minutes start again until the wait ends; the worker refuses leases meanwhile, so it keeps its place and is shown as busy once it has waited as long as a held one may.
  const observeWaits = (): void => {
    const now = clock.now();
    for (const [id, entry] of sent) {
      const waits = waitsForLease(workers.view(id));
      if (waits || entry.waits === true) {
        entry.since = now;
        if (restartingSince.has(id)) restartingSince.set(id, now);
      }
      showWait(id, entry, waits);
      entry.waits = waits;
    }
  };
  const expireRestarts = (): void => {
    for (const [id, since] of restartingSince) {
      if (clock.now() - since >= HEALTH_MS) giveUpRestart(id);
    }
  };
  const sendFailed = async (view: WorkerView, error: unknown): Promise<void> => {
    const code = isSimlockError(error) ? error.code : undefined;
    const reason = code === undefined ? undefined : SKIPPING_CODES[code];
    if (code === "DAEMON_STOPPING" || (isSimlockError(error) && isUplinkLost(error))) {
      const entry = sent.get(view.id);
      if (entry !== undefined) entry.lostAt = clock.now();
      return;
    }
    sent.delete(view.id);
    everSent.delete(view.id);
    if (reason !== undefined) {
      giveUpRestart(view.id);
      skipWorker(view.id, reason, errorMessage(error));
      held.delete(view.id);
      workers.setHeld(view.id, false);
    } else {
      await halt(
        "worker-failed",
        view.id,
        `worker ${view.id} refused its update (${code ?? "unknown"}): ${errorMessage(error)}`,
      );
    }
  };
  let stopped = false;
  // why: a halt, a pause or a stop can land while a tick awaits a worker's call, and that tick must start nothing more.
  const live = (): boolean => !stopped && record?.halted === undefined && record?.paused !== true;
  // why: a tick reads its views and its window before awaiting a worker's call, so each start reads them again: a worker drained, gone, caught up or leased meanwhile, or a window closed, is not started (a worker that cannot serve is caught up outside the window).
  const startable = (id: string): WorkerView | undefined => {
    const view = workers.view(id);
    if (!live() || view === undefined || view.drained) return undefined;
    if (view.connection === "incompatible") return isBehind(view) ? view : undefined;
    return view.connection === "connected" && isBehind(view) && isOpen() ? view : undefined;
  };
  // why: a call that lost its uplink may have reached the worker, so the worker is sent its update again only once it answers, still behind, with no update under way and none that failed since.
  const neverTook = (view: WorkerView, entry: SentEntry): boolean =>
    entry.lostAt !== undefined &&
    (view.connection === "incompatible" ||
      (view.connection === "connected" && view.health !== undefined)) &&
    isBehind(view) &&
    (view.update === undefined || view.update === null) &&
    updateFailure(view.id, view, entry.at) === undefined;
  const send = async (stale: WorkerView): Promise<void> => {
    const view = startable(stale.id);
    // why: a refusal with a skip code ends this round's tries for the worker, a connected one and an incompatible one alike (I6, B12).
    if (view === undefined || skipped.has(view.id)) return;
    const earlier = sent.get(view.id);
    if (earlier !== undefined && !neverTook(view, earlier)) return;
    // why: an incompatible view keeps the leases of its earlier session and serves none, so only a connected worker must be idle.
    if (view.connection !== "incompatible" && !isIdle(view)) return;
    const client = directory.target(view.id)?.client();
    if (client === undefined) return;
    startedThisTick = true;
    sent.set(view.id, { at: clock.now(), since: clock.now() });
    removedSent.delete(view.id);
    everSent.add(view.id);
    expectRestart(view.id);
    try {
      await within(UPDATE_BOUND_MS, client.updateDaemon({ version }));
    } catch (error: unknown) {
      await sendFailed(view, error);
    }
  };
  const within = (delayMs: number, call: Promise<unknown> | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = clock.setTimer(delayMs, resolve);
      void Promise.resolve(call).then(
        () => {
          clock.cancel(timer);
          resolve();
        },
        (error: unknown) => {
          clock.cancel(timer);
          reject(error);
        },
      );
    });
  // why: ADR 0125 §10: the worker that reports the gateway's install shares its updater, so it takes no part in the rollout's steps and is updated with the gateway.
  const sharingInstall = (): WorkerView[] =>
    options.install === undefined
      ? []
      : workers
          .views()
          .filter(
            (view) => view.connection === "connected" && view.host?.install === options.install,
          );
  // why: two Macs of one host name and npm path report one install id, and nothing here tells which of the two the gateway runs beside; none is taken for it then, so both count as any other worker.
  const joinedView = (): WorkerView | undefined => {
    const [only, ...others] = sharingInstall();
    return others.length === 0 ? only : undefined;
  };
  const installUnclear = (to: string): boolean => {
    const sharing = sharingInstall();
    if (sharing.length < 2) return false;
    const names = sharing.map((view) => view.id).join(" and ");
    skip(
      to,
      "shared-install",
      `workers ${names} report this gateway's own install, so the one on its machine is not known: update the gateway by hand`,
      () => sharingInstall().length > 1,
    );
    return true;
  };
  const isCounted = (view: WorkerView): boolean =>
    view.connection === "connected" &&
    statusRead(view) &&
    !view.drained &&
    view.id !== joinedView()?.id;
  const unread = (): boolean =>
    workers.views().some((view) => view.connection === "connected" && !statusRead(view));
  // why: since when a worker is connected with no status read that succeeded: past the 10 minutes a start gives them all, the operator is told which worker keeps the gateway's own update back.
  const unreadSince = new Map<string, number>();
  const observeUnread = (): void => {
    for (const id of unreadSince.keys()) {
      const view = workers.view(id);
      if (view === undefined || statusRead(view)) unreadSince.delete(id);
    }
    for (const view of workers.views()) {
      if (view.connection !== "connected" || statusRead(view) || unreadSince.has(view.id)) continue;
      unreadSince.set(view.id, clock.now());
    }
  };
  const staysUnread = (view: WorkerView): boolean =>
    view.connection === "connected" &&
    !statusRead(view) &&
    clock.now() - (unreadSince.get(view.id) ?? clock.now()) >= SOAK_MS;
  const skipUnread = (kept: FleetStep | null): void => {
    const stuck = workers.views().find(staysUnread);
    if (stuck === undefined || kept?.ok !== true) return;
    const { to } = stepFor(kept);
    if (to === null) return;
    skip(
      to,
      "workers-behind",
      `worker ${stuck.id} is connected, but its status could not be read for 10 minutes`,
      () => {
        const view = workers.view(stuck.id);
        return view !== undefined && staysUnread(view);
      },
    );
  };
  let lastSkip: AutoUpdateStatus["lastSkip"] = null;
  // why: whether what the last skip names still keeps the update back; a skip that no longer does is not shown.
  let skipStands: () => boolean = () => true;
  const shownSkip = (): AutoUpdateStatus["lastSkip"] => (skipStands() ? lastSkip : null);
  // why: a repeat of the same skip emits nothing, but its text may name another worker by now.
  const skip = (
    to: string | null,
    reason: SkipReason,
    text: string,
    stands: () => boolean,
  ): void => {
    const message = text.slice(0, MESSAGE_MAX);
    skipStands = stands;
    if (lastSkip?.reason === reason && lastSkip.to === to) {
      lastSkip = { ...lastSkip, message };
      return;
    }
    lastSkip = { to, reason, message, at: clock.now() };
    eventBus.emit("daemon.update-skipped", { to, reason, message }, "fleet-rollout");
  };
  // why: ADR 0125 §10: the gateway's hold keeps only its own routing away, and agents on that machine ask the worker itself; so the worker is asked, in one step under its lease lock, whether it is idle and takes no new lease from then on. It keeps that until the updater stops it, or until this gives it back.
  let admissionHeldOn: string | undefined;
  let admissionClient: GatewayWorkerClient | undefined;
  const releaseAdmission = (): void => {
    if (admissionHeldOn === undefined) return;
    const client = directory.target(admissionHeldOn)?.client();
    admissionHeldOn = undefined;
    admissionClient = undefined;
    // why: a call that fails is a connection that ended, and the worker's hold ends with it.
    void client?.updateHold({ held: false }).catch(() => undefined);
  };
  const holdAdmission = async (id: string): Promise<boolean> => {
    const client = directory.target(id)?.client();
    if (client === undefined) return false;
    // why: set before the answer, since a call that is given up may still have taken the hold.
    admissionHeldOn = id;
    admissionClient = client;
    let isHeld = false;
    const asked = client.updateHold({ held: true }).then((answer) => {
      isHeld = answer.held;
    });
    await within(HOLD_BOUND_MS, asked).catch(() => undefined);
    // why: the answer is read once: one that comes after the limit is followed by the release.
    const taken = isHeld;
    if (!taken) releaseAdmission();
    return taken;
  };
  // why: the worker's hold ends with its connection, and the updater may install for minutes yet, so a joined worker that reconnects meanwhile is asked again: a lease it grants now would end with the updater's stop.
  let updatedWith: string | undefined;
  const retakeAdmission = async (): Promise<void> => {
    if (!refusing || updatedWith === undefined) return;
    const client = directory.target(updatedWith)?.client();
    if (client !== undefined && client !== admissionClient) await holdAdmission(updatedWith);
  };
  let launching: Promise<void> | undefined;
  let refusing = false;
  // why: the refusal lasts as long as the gateway's update does: the daemon stopping, or the update failing, which the tick that `daemon.update-failed` starts finds as the updater being ready again.
  const endRefusal = (): void => {
    if (!refusing || launching !== undefined || !options.update.ready()) return;
    refusing = false;
    updatedWith = undefined;
    options.coordinator.refuseQueuing(false);
    releaseAdmission();
  };
  // why: the updater stops the joined worker, so its hold lasts as long as the queue refusal: from the launch until the updater is ready again, not only until `start` resolves.
  const updaterRunning = (): boolean => refusing;
  let startedThisTick = false;
  // why: S1's `now` counts as an open window only while a tick still finds something it may start; a worker skipped or refused this round is not something (ADR 0125 §7).
  const dropNow = async (): Promise<void> => {
    if (record?.now === undefined) return;
    record = await file.update(({ now: _now, ...kept }) => kept);
  };
  // why: a refused install is not asked again in the round: each check runs npm, and a tick runs on every view change.
  let installRefused = false;
  // why: the refusal is that of the update asked for, that release alone or with that joined worker, so a newer release is asked for, and one refused while the worker was away is asked again once it is back.
  let refusedFor: { readonly to: string; readonly joined: string | undefined } | undefined;
  const skipFor = async (
    to: string,
    error: unknown,
    joined: WorkerView | undefined,
  ): Promise<void> => {
    // why: ADR 0147 §4: a release nobody can prove to be ours is wrong for the whole fleet, so it halts the rollout as a worker's same answer does.
    if (codeOf(error) === "UPDATE_NOT_VERIFIED") {
      await halt("gateway-failed", null, errorMessage(error), to);
      return;
    }
    const reason = SKIPPING_CODES[codeOf(error) ?? ""];
    if (reason === undefined) return;
    installRefused = true;
    refusedFor = { to, joined: joined?.id };
    skip(to, reason, errorMessage(error), () => installRefused);
  };
  // why: with a worker counted, the step the daily check kept for an empty fleet gives way to its nearer release when the first serves no worker as old as the gateway's.
  const stepFor = (picked: Extract<FleetStep, { ok: true }>): Extract<FleetStep, { ok: true }> => {
    const { nearer } = picked;
    const counting = workers.views().some(isCounted);
    return counting &&
      nearer !== undefined &&
      picked.oldestWorker !== undefined &&
      isNewerVersion(picked.oldestWorker, version)
      ? { ok: true, to: nearer.to, oldestWorker: nearer.oldestWorker }
      : picked;
  };
  // why: I4's text for a release that closes the window: the counted worker furthest behind is the one named, the gateway's own update waiting for the operator to catch it up.
  const updateByHand = (to: string, oldestWorker: string): void => {
    const oldest = workers
      .views()
      .filter((view) => isCounted(view) && view.version !== undefined)
      .sort((left, right) =>
        left.version === right.version
          ? left.id.localeCompare(right.id)
          : isNewerVersion(left.version ?? "", right.version ?? "")
            ? 1
            : -1,
      )[0];
    if (oldest === undefined) return;
    skip(
      to,
      "fleet-window",
      `${to} serves workers from ${oldestWorker} on, and ${oldest.id} runs ${oldest.version}: update the fleet by hand`,
      () => closingRelease()?.to === to && workers.views().some(isCounted),
    );
  };
  // why: the release that serves no worker as old as the gateway's, and so closes the window: the one the daily check found blocked, or its step once a worker counts.
  const closedBy = (
    picked: Extract<FleetStep, { ok: true }>,
  ): { readonly to: string; readonly oldestWorker: string } | undefined => {
    const { blocked, oldestWorker, to } = picked;
    if (oldestWorker === undefined) return undefined;
    if (to === null) return blocked === undefined ? undefined : { to: blocked, oldestWorker };
    return workers.views().some(isCounted) && isNewerVersion(oldestWorker, version)
      ? { to, oldestWorker }
      : undefined;
  };
  const closingRelease = (): ReturnType<typeof closedBy> => {
    const kept = options.step();
    return kept?.ok === true ? closedBy(stepFor(kept)) : undefined;
  };
  const ownUpdateHeld = (picked: Extract<FleetStep, { ok: true }>): boolean => {
    const closed = closedBy(picked);
    if (closed !== undefined) updateByHand(closed.to, closed.oldestWorker);
    return closed !== undefined || picked.to === null;
  };
  // why: past the window's end the skip still says why the update did not happen in it.
  const requestWaiting = (to: string): boolean => {
    const waits = (): boolean => options.coordinator.waitingRequests().length > 0;
    if (!waits()) return false;
    skip(to, "fleet-queue", "a fleet request is waiting", () => waits() || !isOpen());
    return true;
  };
  // why: a launch ends only when the daemon stops or the update fails, so a tick starts it and does not wait for it; the queue refusal lasts until the updater is ready again, found when `start` returns or by the tick a failure starts, and a refused install is skipped.
  const launchOwn = (to: string, joined: WorkerView | undefined): OwnUpdate => {
    options.coordinator.refuseQueuing(true);
    refusing = true;
    if (requestWaiting(to)) {
      endRefusal();
      return "waiting";
    }
    updatedWith = joined?.id;
    const launch = options.update
      .start(to, { ...(joined === undefined ? {} : { withWorker: true }), canStart: startsNow })
      .then(
        (started) => {
          // why: a window that closed during the coordinator's checks cancelled the launch, so no updater will stop the joined worker: its hold ends here.
          if (started === "cancelled") releaseUnsent();
        },
        (error: unknown) => skipFor(to, error, joined),
      );
    launching = launch;
    void launch
      // why: a halt the disk did not take rejects, and the refusal must end all the same.
      .catch(() => undefined)
      .then(async () => {
        launching = undefined;
        endRefusal();
        await haltOnOwnFailure();
      })
      .catch(() => undefined);
    return "started";
  };
  // why: the coordinator reads this after its awaits, so a pause, a halt or a stop that landed in them cancels the launch as a closed window does.
  const startsNow = (): boolean => live() && isOpen();
  const releaseUnsent = (): void => {
    for (const id of [...held.keys()].filter((heldId) => !sent.has(heldId))) {
      held.delete(id);
      workers.setHeld(id, false);
    }
  };
  const anyBehind = (): boolean => workers.views().filter(isCounted).some(isBehind);
  const hold = (view: WorkerView): void => {
    held.set(view.id, clock.now());
    workers.setHeld(view.id, true);
  };
  // why: the worker on the gateway's install is held until idle (ADR 0125 §10).
  const joinedIdle = (given: WorkerView, to: string): boolean => {
    // why: a worker's refused update must not stand for a busy round.
    if (skipped.get(given.id) === "busy") return false;
    if (!held.has(given.id)) hold(given);
    // why: the view given was read before the install check's await, and a lease may have been granted since; the hold is on, so the view read now is the last one to count.
    const view = workers.view(given.id);
    if (view?.connection !== "connected") return false;
    if (isIdle(view)) return true;
    skipLongBusy(view.id, to);
    return false;
  };
  const skipLongBusy = (id: string, to: string): void => {
    if (clock.now() - (held.get(id) ?? 0) < IDLE_WAIT_MS) return;
    const message = `worker ${id} shares the gateway's install and was not idle for 30 minutes`;
    skipWorker(id, "busy", message, to);
    held.delete(id);
    workers.setHeld(id, false);
    // why: past the window's end the skip still says why the update did not happen in it.
    skip(to, "busy", message, () => skipped.get(id) === "busy" || !isOpen());
  };
  const installAllowed = async (to: string, joined: WorkerView | undefined): Promise<boolean> => {
    if (refusedFor?.to === to && refusedFor.joined === joined?.id) return false;
    if (await options.update.newerOnDisk(to)) return false;
    try {
      await options.update.requireInstall(
        to,
        joined === undefined ? undefined : { withWorker: true },
      );
      installRefused = false;
      return true;
    } catch (error: unknown) {
      await skipFor(to, error, joined);
      return false;
    }
  };
  const takeStep = (picked: ReturnType<typeof stepFor>): { readonly to: string } | "skipped" => {
    if (ownUpdateHeld(picked) || picked.to === null) return "skipped";
    return installUnclear(picked.to) ? "skipped" : { to: picked.to };
  };
  // why: "waiting" is a skip a later tick may lift (a queued request, a busy updater, a closed window, a worker that fell behind meanwhile), so S1's `now` stays; "skipped" is the step's own refusal for this round.
  const ownStep = (): { readonly to: string } | OwnUpdate => {
    const kept = options.step();
    if (launching !== undefined || !options.update.ready()) return "waiting";
    // why: a worker not yet read may share the gateway's install, which the launch must name; its first read changes a view and starts the next tick.
    if (unread()) {
      skipUnread(kept);
      return "waiting";
    }
    if (kept?.ok === false) {
      skip(null, "resolve-failed", kept.message, () => options.step()?.ok === false);
      return "skipped";
    }
    return kept === null ? "skipped" : takeStep(stepFor(kept));
  };
  // why: an attempt that ends before its launch gives back the holds it took, but not a running updater's: it will stop the joined worker.
  const endAttempt = (result: OwnUpdate): OwnUpdate => {
    releaseUnsent();
    releaseAdmission();
    return result;
  };
  // why: the install check awaited a worker-side call, so the window, the fleet, the updater, the joined worker and the step (a worker may have joined that the chosen release serves no more) are read again before the launch.
  const reread = (joined: WorkerView | undefined): { readonly to: string } | OwnUpdate => {
    const unchanged = live() && isOpen() && !anyBehind() && joinedView()?.id === joined?.id;
    return unchanged ? ownStep() : "waiting";
  };
  // why: "idle" is the joined worker's wait for its leases to end, which keeps its hold; any other end of the attempt releases it.
  const attempt = async (
    to: string,
    joined: WorkerView | undefined,
  ): Promise<OwnUpdate | "idle"> => {
    if (requestWaiting(to)) return "waiting";
    if (!(await installAllowed(to, joined))) return "skipped";
    const again = reread(joined);
    if (typeof again === "string") return again;
    // why: the launch refuses while a request waits, so the joined worker is not held for it: a hold taken and given back by the same tick changes its view twice and starts the next tick at once, for as long as the request waits.
    if (joined === undefined) return launchOwn(again.to, undefined);
    return requestWaiting(again.to) ? "waiting" : attemptWith(joined, again.to);
  };
  const attemptWith = async (joined: WorkerView, to: string): Promise<OwnUpdate | "idle"> => {
    if (!joinedIdle(joined, to) || !(await joinedHeld(joined.id, to))) {
      return skipped.get(joined.id) === "busy" ? "skipped" : "idle";
    }
    // why: the worker's answer was awaited too, so what the launch rests on is read once more.
    const last = reread(joined);
    return typeof last === "string" ? last : launchOwn(last.to, joined);
  };
  const joinedHeld = async (id: string, to: string): Promise<boolean> => {
    if (await holdAdmission(id)) return true;
    skipLongBusy(id, to);
    return false;
  };
  const updateSelf = async (): Promise<OwnUpdate> => {
    const step = ownStep();
    if (typeof step === "string") return updaterRunning() ? step : endAttempt(step);
    const result = await attempt(step.to, joinedView());
    if (result === "idle") return "waiting";
    return result === "started" ? result : endAttempt(result);
  };
  // why: a worker sent an update before its view named the gateway's install is recognised later; the updater stops it with the gateway, so its sent entry (a return within 30 minutes, a soak) would halt the rollout for a stop it expects, and as in flight it would keep `behind` non-empty and the gateway's own update never tried.
  const forgetJoined = (): void => {
    const id = joinedView()?.id;
    if (id === undefined) return;
    sent.delete(id);
    giveUpRestart(id);
  };
  const releaseJoined = (): void => {
    const id = joinedView()?.id;
    if (id === undefined || !held.delete(id)) return;
    workers.setHeld(id, false);
  };
  const releaseAll = (): void => {
    for (const id of held.keys()) workers.setHeld(id, false);
    held.clear();
  };
  const halt = async (
    reason: FleetHalt["reason"],
    workerId: string | null,
    message: string,
    to: string = version,
  ): Promise<void> => {
    // why: a halted worker is no longer watched, or the next tick after a resume would halt for it again.
    if (workerId !== null) {
      sent.delete(workerId);
      giveUpRestart(workerId);
    }
    releaseAll();
    const halted: FleetHalt = {
      to,
      workerId,
      reason,
      message: message.slice(0, MESSAGE_MAX),
      at: clock.now(),
    };
    let isNew = false;
    try {
      record = await file.update((current) => {
        isNew = current.halted === undefined;
        return isNew ? { ...current, halted } : current;
      });
    } catch (error: unknown) {
      if (isNew) {
        record = { ...record, halted };
        unsavedHalt = halted;
      }
      throw error;
    } finally {
      // why: the rollout stands still from here on whether or not the disk took the halt, so it is announced once and only its write is tried again.
      if (isNew) {
        eventBus.emit(
          "fleet.update-halted",
          { to, workerId, reason, message: halted.message },
          "fleet-rollout",
        );
      }
    }
  };
  // why: a halt the disk did not take would be gone after a restart, and the rollout would go on past the failure.
  let unsavedHalt: FleetHalt | undefined;
  const saveHalt = async (): Promise<void> => {
    const halted = unsavedHalt;
    if (halted === undefined) return;
    try {
      await file.update((current) =>
        unsavedHalt === undefined ? current : { ...current, halted },
      );
      unsavedHalt = undefined;
    } catch {
      return;
    }
  };
  const haltGateway = (failure: { readonly to: string; readonly stage: string }): Promise<void> =>
    halt(
      "gateway-failed",
      null,
      `the gateway failed to update to ${failure.to} (${failure.stage})`,
      failure.to,
    );
  // why: a sent worker must be back on the gateway's version within 30 minutes and then stay connected for the 10-minute soak (ADR 0125 §7); a worker past both is no longer watched.
  const isBack = (view: WorkerView | undefined): boolean =>
    view?.connection === "connected" && view.version === version && view.health === "running";
  // why: the 30 minutes end the wait for the return, so a worker first seen healthy past them is not back in time. The health deadline and the soak read one observation of a sent worker, made in every tick, a paused or halted one too, so a worker back while the rollout stood still is seen back and one gone at the soak's end is not passed; the soak ends only for a worker seen healthy once it is over.
  const observe = (id: string, entry: SentEntry): void => {
    const now = clock.now();
    const back = isBack(workers.view(id));
    if (entry.backAt === undefined && back && now - entry.since < HEALTH_MS) entry.backAt = now;
    if (back && entry.backAt !== undefined && now - entry.backAt >= SOAK_MS) sent.delete(id);
  };
  const observeSent = (): void => {
    for (const [id, entry] of sent) observe(id, entry);
  };
  const updateFailure = (
    id: string,
    view: WorkerView | undefined,
    sentAt: number,
  ): string | undefined => {
    const failed = view?.lastUpdateFailure;
    return failed !== undefined && failed !== null && failed.to === version && failed.at >= sentAt
      ? `worker ${id} failed to update (${failed.stage}): ${failed.message}`
      : undefined;
  };
  const soakMessage = (id: string, view: WorkerView | undefined): string =>
    view?.connection === "connected"
      ? `worker ${id} was unhealthy within 10 minutes of updating to ${version}`
      : `worker ${id} disconnected within 10 minutes of updating to ${version}`;
  const healthProblem = (
    id: string,
    entry: SentEntry,
  ): { readonly reason: FleetHalt["reason"]; readonly message: string } | undefined => {
    const view = workers.view(id);
    const now = clock.now();
    const failure = updateFailure(id, view, entry.at);
    if (failure !== undefined) return { reason: "worker-failed", message: failure };
    observe(id, entry);
    if (!sent.has(id)) return undefined;
    if (entry.backAt !== undefined) {
      return isBack(view)
        ? undefined
        : { reason: "worker-unhealthy", message: soakMessage(id, view) };
    }
    return now - entry.since >= HEALTH_MS
      ? {
          reason: "worker-unhealthy",
          message: `worker ${id} was not back on ${version} within 30 minutes`,
        }
      : undefined;
  };
  // why: a worker read again after its call was lost, and found not to have taken the update, is an ordinary worker behind: its wait for an idle moment is no update that does not come back.
  const forgetNeverTook = (): void => {
    for (const [id, entry] of sent) {
      const view = workers.view(id);
      if (view === undefined || !neverTook(view, entry)) continue;
      if (view.lastSeenAt <= (entry.lostAt ?? 0)) continue;
      sent.delete(id);
      everSent.delete(id);
      giveUpRestart(id);
    }
  };
  const checkRemoved = async (): Promise<boolean> => {
    for (const [id, at] of removedSent) {
      const view = workers.view(id);
      if (view?.health === undefined || view.health === "starting") continue;
      removedSent.delete(id);
      const failure = updateFailure(id, view, at);
      if (failure === undefined) continue;
      await halt("worker-failed", id, failure);
      return true;
    }
    return false;
  };
  const checkHealth = async (): Promise<boolean> => {
    if (await checkRemoved()) return true;
    forgetNeverTook();
    for (const [id, entry] of sent) {
      const problem = healthProblem(id, entry);
      if (problem === undefined) continue;
      await halt(problem.reason, id, problem.message);
      return true;
    }
    return false;
  };
  const isBehind = (view: WorkerView): boolean =>
    view.version !== undefined && isNewerVersion(version, view.version);
  const isOpen = (): boolean => {
    const asked = record?.now !== undefined && clock.now() - record.now.at < NOW_MS;
    return options.inWindow(options.window(), options.localMinuteOfDay(clock.now())) || asked;
  };
  // why: S1's `pending.from` is the running version only at a start that found the update lost; during a live attempt it is also the running version, so only the first tick reads it as a failure. An updater of the gateway before this one may still run, which keeps `ready` false; how it ends is in `failed` then.
  const gatewayFailureOf = (
    current: FleetRolloutRecord,
    starting: boolean,
  ): { readonly to: string; readonly stage: string } | undefined => {
    if (current.failed?.from === version) return current.failed;
    return starting && options.update.ready() && current.pending?.from === version
      ? { ...current.pending, stage: "installing" }
      : undefined;
  };
  // why: the gateway's own updater writes S1 while the rollout runs, so each tick reads it again; false ends the tick.
  const readRecord = async (): Promise<boolean> => {
    const starting = record === undefined;
    startedThisTick = false;
    await saveHalt();
    const stored = await file.read();
    const current = unsavedHalt === undefined ? stored : { ...stored, halted: unsavedHalt };
    record = current;
    if (current.halted !== undefined || current.paused === true) {
      releaseAll();
      return false;
    }
    const failure = gatewayFailureOf(current, starting);
    if (failure === undefined) return true;
    await haltGateway(failure);
    return false;
  };
  // why: a launch that failed before `start` returned has written `failed` already, so the halt is written then and not at the next tick.
  const haltOnOwnFailure = async (): Promise<void> => {
    const failure = gatewayFailureOf(await file.read(), false);
    if (failure !== undefined) await haltGateway(failure);
  };
  const startRound = (): void => {
    if (!roundChanged()) return;
    for (const id of skipped.keys()) workers.setSkip(id, null);
    skipped.clear();
    refusedFor = undefined;
  };
  // why: an incompatible worker serves nothing and is asked only `daemon.update`, so it is caught up at once, apart from the rollout's steps (ADR 0125 §6).
  const catchUpIncompatible = async (): Promise<void> => {
    for (const view of workers.views()) {
      if (view.connection !== "incompatible") continue;
      if (view.drained || !isBehind(view)) sent.delete(view.id);
      else await send(view);
    }
  };
  // why: a worker restarts to update, so it is disconnected or not yet healthy on the new version meanwhile; until it is back or its 30 minutes end it is still in flight, holds its slot and keeps the rollout unfinished.
  const unsettledSent = (behind: readonly WorkerView[]): WorkerView[] =>
    [...sent.keys()].flatMap((id) => {
      const view = workers.view(id);
      return view !== undefined &&
        view.connection !== "incompatible" &&
        !view.drained &&
        view.id !== joinedView()?.id &&
        !isBack(view) &&
        !behind.some((candidate) => candidate.id === id)
        ? [view]
        : [];
    });
  // why: a sent worker refuses leases until its update ends, so it keeps its hold and its place however long that takes.
  const staysHeld = (view: WorkerView, heldAt: number): boolean =>
    sent.has(view.id) || isIdle(view) || clock.now() - heldAt < IDLE_WAIT_MS;
  const releaseSettled = (behind: readonly WorkerView[]): void => {
    for (const [id, heldAt] of held) {
      if (id === joinedView()?.id) continue;
      const view = behind.find((candidate) => candidate.id === id);
      if (view !== undefined && staysHeld(view, heldAt)) continue;
      if (view !== undefined) skipWorker(id, "busy", `worker ${id} was not idle for 30 minutes`);
      held.delete(id);
      workers.setHeld(id, false);
    }
  };
  const announceFinished = async (behind: readonly WorkerView[]): Promise<void> => {
    if (behind.length > 0 || record?.lastUpdate?.to !== version || record.announced === version) {
      return;
    }
    record = await file.update((current) => ({ ...current, announced: version }));
    eventBus.emit(
      "fleet.update-finished",
      { to: version, workers: everSent.size },
      "fleet-rollout",
    );
  };
  // why: the gateway's restart forgets who was sent, so its own update waits until the last worker has stayed healthy too: one that fails its 10 minutes must still halt.
  const updateOwn = async (soaking: boolean): Promise<void> => {
    const result = soaking ? ownStep() : await updateSelf();
    // why: a resume goes on with what the operator asked for, so a halt keeps S1's `now`.
    const halted = record?.halted !== undefined;
    if (result === "skipped" && launching === undefined && !halted) await dropNow();
  };
  const warnStuck = (behind: readonly WorkerView[]): void => {
    const stuck = behind.find((view) => skipped.has(view.id));
    const picked = options.step();
    if (stuck !== undefined && picked?.ok === true && picked.to !== null) {
      skip(
        picked.to,
        "workers-behind",
        `worker ${stuck.id} runs ${stuck.version}, behind this gateway (${skipped.get(stuck.id)})`,
        () => {
          const view = workers.view(stuck.id);
          return view !== undefined && !view.drained && isBehind(view);
        },
      );
    }
  };
  const roomFor = (back: readonly WorkerView[], inFlight: number): number => {
    const soaked = (view: WorkerView): boolean =>
      clock.now() - (backSince.get(view.id) ?? clock.now()) >= SOAK_MS;
    const soaking = back.length > 0 && !back.some(soaked);
    return Math.max(0, soaking ? 0 : (back.length === 0 ? 1 : maxUnavailable) - inFlight);
  };
  // why: until the soak ends a fleet still reconnecting can look complete, or show no canary, so nothing is held, announced or started for the gateway; a worker already back counts as back since the start, but one this gateway updated only since its return.
  const soaking = (counted: readonly WorkerView[]): boolean => {
    if (clock.now() - options.startedAt >= SOAK_MS) return false;
    for (const { id } of counted.filter((view) => isBack(view) && !everSent.has(view.id))) {
      backSince.set(id, options.startedAt);
    }
    return true;
  };
  const holdNext = async (candidates: readonly WorkerView[], room: number): Promise<void> => {
    for (const view of [...candidates].sort(byLeasesThenId).slice(0, room)) {
      if (!live()) return;
      if (startable(view.id) === undefined) continue;
      hold(view);
      await send(view);
    }
  };
  const roll = async (
    behind: readonly WorkerView[],
    back: readonly WorkerView[],
  ): Promise<void> => {
    warnStuck(behind);
    // why: a sent worker that is not back yet is in flight whether or not it is still held, since a pause or a halt releases every hold.
    const inFlight = behind.filter((view) => held.has(view.id) || sent.has(view.id));
    for (const view of inFlight) await send(view);
    await holdNext(
      behind.filter((candidate) => !inFlight.includes(candidate) && !skipped.has(candidate.id)),
      roomFor(back, inFlight.length),
    );
    if (live() && !startedThisTick && behind.every((view) => skipped.has(view.id))) {
      await dropNow();
    }
  };
  const present = (
    fields: Partial<Record<keyof ReportedWorker, unknown>>,
  ): Partial<ReportedWorker> =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  type ReportedWorker = NonNullable<UpdateStatus["rollout"]>["workers"][number];
  // why: `waitingFor` is the release the gateway's own update is to reach first: a worker on the old release is not done, it waits for the workers' turn.
  const settledState = (
    view: WorkerView,
    waitingFor: string | undefined,
  ): "ahead" | "done" | "next" => {
    const running = view.version ?? version;
    if (isNewerVersion(running, version)) return "ahead";
    return waitingFor !== undefined && isNewerVersion(waitingFor, running) ? "next" : "done";
  };
  const reportedState = (view: WorkerView, waitingFor?: string): ReportedWorker["state"] => {
    if (staysUnread(view)) return "skipped";
    if (view.drained) return "drained";
    if (!isBehind(view)) return settledState(view, waitingFor);
    if (skipped.has(view.id)) return "skipped";
    if (sent.has(view.id)) return "sent";
    return held.has(view.id) ? "held" : "next";
  };
  // why: a worker that is done, skipped, drained or ahead has no hold a lease count would explain.
  const LEASES_SHOWN: ReadonlySet<string> = new Set(["held", "sent", "next"]);
  const reasonOf = (view: WorkerView): SkipReason | undefined =>
    staysUnread(view) ? "workers-behind" : skipped.get(view.id);
  const reportedWorker = (view: WorkerView, waitingFor?: string): ReportedWorker => {
    const state = reportedState(view, waitingFor);
    return {
      workerId: view.id,
      // why: the version and the label are the worker's own claims, and one past the report's bound would fail the whole answer.
      version: (view.version ?? "").slice(0, VERSION_MAX),
      state,
      ...present({
        label: view.label?.slice(0, LABEL_MAX),
        skipReason: state === "skipped" ? reasonOf(view) : undefined,
        leases: LEASES_SHOWN.has(state) ? leaseCount(view) : undefined,
        heldAt: held.get(view.id),
        sentAt: sent.get(view.id)?.at,
      }),
    };
  };
  const reported = (view: WorkerView): boolean =>
    view.version !== undefined &&
    (staysUnread(view) ||
      (view.id !== joinedView()?.id &&
        (sent.has(view.id) || (view.connection !== "disconnected" && statusRead(view)))));
  const reportedStep = (
    listed: readonly ReportedWorker[],
    isHalted: boolean,
    ownPending: boolean,
  ): NonNullable<UpdateStatus["rollout"]>["step"] => {
    if (isHalted) return "halted";
    if (stored()?.paused === true) return "paused";
    if (listed.some((entry) => ["held", "sent", "next", "skipped"].includes(entry.state))) {
      return workers.views().some((view) => isCounted(view) && isBack(view)) ? "workers" : "canary";
    }
    return ownPending ? "gateway" : "done";
  };
  const ownUpdateTo = (): string | undefined => {
    const picked = options.step();
    return picked?.ok === true && picked.to !== null ? picked.to : undefined;
  };
  const reportedTo = (haltedTo: string | undefined, ownTo: string | undefined): string =>
    haltedTo ?? ownTo ?? version;
  // why: ADR 0125 §11: what an operator sees of the rollout; the worker on the gateway's install and a disconnected one that was never sent take no part in its steps. One whose status stays unread is listed as skipped, since the gateway's own update waits for it.
  const report = (): NonNullable<UpdateStatus["rollout"]> => {
    const views = workers
      .views()
      .filter(reported)
      .sort((left, right) => left.id.localeCompare(right.id));
    const halted = stored()?.halted ?? null;
    const ownUpdate = ownUpdateTo();
    const step = reportedStep(
      views.map((view) => reportedWorker(view)),
      halted !== null,
      ownUpdate !== undefined,
    );
    return {
      to: reportedTo(halted?.to, step === "gateway" ? ownUpdate : undefined),
      step,
      workers: views.map((view) =>
        reportedWorker(view, step === "gateway" ? ownUpdate : undefined),
      ),
      halted,
    };
  };
  return {
    // why: the operator may have mended the install that was refused, so asking for the update asks npm again; a resume does too.
    now: () =>
      serially(async () => {
        refusedFor = undefined;
        record = await file.update((current) => ({ ...current, now: { at: clock.now() } }));
      }),
    resume: () =>
      serially(async () => {
        refusedFor = undefined;
        unsavedHalt = undefined;
        record = await clearHalt(file);
      }),
    report,
    stop() {
      stopped = true;
      unsubscribeRemoved();
    },
    status: () => ({
      halted: stored()?.halted ?? null,
      held: [...held].map(([workerId, at]) => ({ workerId, at })),
      lastSkip: shownSkip(),
      paused: stored()?.paused === true,
      firstBackAt: backSince.size === 0 ? null : Math.min(...backSince.values()),
      sentCount: everSent.size,
      sent: [...sent].map(([workerId, entry]) => ({
        workerId,
        at: entry.at,
        backAt: entry.backAt ?? null,
      })),
      skipped: [...skipped].map(([workerId, reason]) => ({ workerId, reason })),
    }),
    pause: () =>
      serially(async () => {
        record = await file.update(({ now: _now, ...kept }) => ({ ...kept, paused: true }));
        releaseAll();
      }),
    async tick() {
      if (stopped) return;
      endRefusal();
      forgetJoined();
      startRound();
      observeWaits();
      expireRestarts();
      observeBack();
      observeUnread();
      await retakeAdmission();
      if (!(await readRecord())) {
        observeSent();
        return;
      }
      const open = isOpen();
      await catchUpIncompatible();
      if (await checkHealth()) return;
      const counted = workers.views().filter(isCounted);
      if (soaking(counted)) return;
      const lagging = counted.filter(isBehind);
      const behind = [...lagging, ...unsettledSent(lagging)];
      releaseSettled(behind);
      await announceFinished(behind);
      if (!open) {
        // why: a running updater keeps the joined worker's hold, as it will stop that worker.
        if (!updaterRunning()) releaseUnsent();
        return;
      }
      if (behind.length === 0) await updateOwn(counted.some((view) => sent.has(view.id)));
      else {
        // why: a tick that rolls does not attempt the gateway's own update, so the joined worker's wait for its leases ends with it; a running updater keeps its hold, as it will stop that worker.
        if (!updaterRunning()) releaseJoined();
        await roll(behind, counted.filter(isBack));
      }
      // why: cleared only once the tick had its say, so the same skip for another worker is no new one.
      lastSkip = shownSkip();
    },
  };
}

export interface FleetRolloutTicksOptions {
  readonly clock: Clock;
  readonly eventBus: Pick<EventBus, "subscribe">;
  readonly logger: Logger;
  readonly rollout: Pick<FleetRollout, "tick">;
  readonly workers: Pick<WorkerRegistry, "onViewsChanged">;
}

const TICK_INTERVAL_MS = 5 * 60_000;

// why: a tick runs on the clock and on each view change, one at a time; a change that arrives during a tick runs one more after it, since the tick may have read the view before it.
export function startFleetRolloutTicks(options: FleetRolloutTicksOptions): {
  dispose(): void;
} {
  const { clock, eventBus, logger, rollout, workers } = options;
  let running = false;
  let again = false;
  let disposed = false;
  const run = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        try {
          await rollout.tick();
        } catch (error: unknown) {
          logger.warn("The fleet rollout's tick failed", { message: errorMessage(error) });
        }
      } while (again && !disposed);
    } finally {
      running = false;
    }
  };
  let timer = clock.setTimer(TICK_INTERVAL_MS, () => void tickAndRearm());
  const tickAndRearm = async (): Promise<void> => {
    await run();
    if (!disposed) timer = clock.setTimer(TICK_INTERVAL_MS, () => void tickAndRearm());
  };
  const unsubscribe = workers.onViewsChanged(() => void run());
  // why: the gateway's own update fails after `start` returned, and its refusal of queued requests and the halt end then, not at the next tick up to 5 minutes later (ADR 0125 §6).
  const unsubscribeFailed = eventBus.subscribe("daemon.update-failed", () => void run());
  return {
    dispose: () => {
      disposed = true;
      unsubscribe();
      unsubscribeFailed();
      clock.cancel(timer);
    },
  };
}
