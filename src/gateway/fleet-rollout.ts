import type { EventBus } from "../bus/index.js";
import { inWindow } from "../core/config/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import type { AutoUpdateStatus, UpdateStatus } from "../contract/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import { isUplinkLost, type WorkerDirectory } from "./fleet-ports.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import type { WorkerRegistry, WorkerView } from "./worker-registry.js";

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
  write(record: FleetRolloutRecord): Promise<void>;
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
  requireInstall(options?: { readonly withWorker?: boolean }): Promise<void>;
  start(to: string, options?: { readonly withWorker?: boolean }): Promise<boolean>;
}

export interface FleetRolloutOptions {
  readonly clock: Clock;
  readonly coordinator: Pick<FleetLeaseCoordinator, "refuseQueuing" | "waitingRequests">;
  readonly directory: Pick<WorkerDirectory, "target">;
  readonly eventBus: Pick<EventBus, "emit">;
  readonly file: FleetRolloutFile;
  /** why: the gateway's own install id (I7); a worker reporting the same one shares its install. */
  readonly install?: string | undefined;
  readonly localMinuteOfDay: (epochMs: number) => number;
  readonly window: () => string | undefined;
  readonly maxUnavailable: number;
  readonly step: () => FleetStep | null;
  readonly update: GatewayOwnUpdate;
  readonly version: string;
  readonly workers: Pick<WorkerRegistry, "setHeld" | "setSkip" | "view" | "views">;
}

export interface FleetRolloutStatus {
  readonly halted: FleetHalt | null;
  readonly held: ReadonlyArray<{ readonly workerId: string; readonly at: number }>;
  readonly lastSkip: AutoUpdateStatus["lastSkip"];
  readonly paused: boolean;
  readonly skipped: ReadonlyArray<{ readonly workerId: string; readonly reason: SkipReason }>;
}

export interface FleetRollout {
  now(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  report(): NonNullable<UpdateStatus["rollout"]>;
  status(): FleetRolloutStatus;
  tick(): Promise<void>;
}

/** why: a resume also drops `failed`, or the next tick would read it as a new failure and halt again (S1); it works with no rollout, so a halt is always clearable. */
export async function clearHalt(file: FleetRolloutFile): Promise<FleetRolloutRecord> {
  const { halted: _halted, paused: _paused, failed: _failed, ...kept } = await file.read();
  await file.write(kept);
  return kept;
}

function leaseCount(view: WorkerView): number {
  return view.leases?.length ?? 0;
}

const SOAK_MS = 10 * 60_000;
const IDLE_WAIT_MS = 30 * 60_000;
const HEALTH_MS = 30 * 60_000;
// why: above the worker's own npm `view` and `root -g` (30 s each), as `worker.update`'s bound is; at it the call counts as sent and the next tick reads the view (ADR 0125, I6).
const UPDATE_BOUND_MS = 90_000;
const MESSAGE_MAX = 2000;
const NOW_MS = 24 * 60 * 60_000;
const SKIPPING_CODES: Readonly<Record<string, SkipReason>> = {
  UPDATE_UNSUPPORTED_INSTALL: "unsupported-install",
  UPDATE_SHARED_INSTALL: "shared-install",
  UPDATE_RESOLVE_FAILED: "resolve-failed",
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
  // why: a round is one window, or one local day with no window; what was skipped in it is tried again in the next (ADR 0125 §7).
  const roundEnded = (minute: number, open: boolean): boolean => {
    const ended =
      options.window() === undefined
        ? lastMinute !== null && minute < lastMinute
        : wasOpen && !open;
    lastMinute = minute;
    wasOpen = open;
    return ended;
  };
  let record: FleetRolloutRecord | undefined;
  const held = new Map<string, number>();
  const skipped = new Map<string, SkipReason>();
  // why: the worker's own status never says it was skipped, so the gateway shows the skip on its view, for the console's version line.
  const skipWorker = (id: string, reason: SkipReason, message: string, to = version): void => {
    skipped.set(id, reason);
    workers.setSkip(id, { to, reason, message: message.slice(0, MESSAGE_MAX), at: clock.now() });
  };
  const sent = new Map<string, { readonly at: number; backAt?: number }>();
  const everSent = new Set<string>();
  let firstBackAt: number | undefined;
  const sendFailed = async (view: WorkerView, error: unknown): Promise<void> => {
    sent.delete(view.id);
    everSent.delete(view.id);
    const code = isSimlockError(error) ? error.code : undefined;
    const reason = code === undefined ? undefined : SKIPPING_CODES[code];
    if (reason !== undefined) {
      skipWorker(view.id, reason, errorMessage(error));
      held.delete(view.id);
      workers.setHeld(view.id, false);
    } else if (code === "DAEMON_STOPPING" || (isSimlockError(error) && isUplinkLost(error))) {
      return;
    } else {
      await halt(
        "worker-failed",
        view.id,
        `worker ${view.id} refused its update (${code ?? "unknown"}): ${errorMessage(error)}`,
      );
    }
  };
  // why: a halt or a pause can land while a tick awaits a worker's call, and that tick must start nothing more.
  const live = (): boolean => record?.halted === undefined && record?.paused !== true;
  const send = async (view: WorkerView): Promise<void> => {
    if (!live() || sent.has(view.id) || leaseCount(view) > 0) return;
    const client = directory.target(view.id)?.client();
    if (client === undefined) return;
    startedThisTick = true;
    sent.set(view.id, { at: clock.now() });
    everSent.add(view.id);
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
  const joinedView = (): WorkerView | undefined =>
    options.install === undefined
      ? undefined
      : workers
          .views()
          .find(
            (view) => view.connection === "connected" && view.host?.install === options.install,
          );
  const isCounted = (view: WorkerView): boolean =>
    view.connection === "connected" && !view.drained && view.id !== joinedView()?.id;
  let lastSkip: AutoUpdateStatus["lastSkip"] = null;
  // why: a repeat of the same skip changes nothing a reader sees, so it emits nothing.
  const skip = (to: string | null, reason: SkipReason, message: string): void => {
    if (lastSkip?.reason === reason && lastSkip.to === to) return;
    lastSkip = { to, reason, message: message.slice(0, MESSAGE_MAX), at: clock.now() };
    eventBus.emit(
      "daemon.update-skipped",
      { to, reason, message: lastSkip.message },
      "fleet-rollout",
    );
  };
  let launching: Promise<void> | undefined;
  let refusing = false;
  // why: the refusal lasts as long as the gateway's update does: the daemon stopping, or the update failing, which the tick that `daemon.update-failed` starts finds as the updater being ready again.
  const endRefusal = (): void => {
    if (!refusing || launching !== undefined || !options.update.ready()) return;
    refusing = false;
    options.coordinator.refuseQueuing(false);
  };
  // why: the updater stops the joined worker, so its hold lasts as long as the queue refusal: from the launch until the updater is ready again, not only until `start` resolves.
  const updaterRunning = (): boolean => refusing;
  let startedThisTick = false;
  // why: S1's `now` counts as an open window only while a tick still finds something it may start; a worker skipped or refused this round is not something (ADR 0125 §7).
  const dropNow = async (): Promise<void> => {
    if (record?.now === undefined) return;
    const { now: _now, ...kept } = record;
    record = kept;
    await file.write(record);
  };
  const skipFor = (to: string, error: unknown): void => {
    const reason = SKIPPING_CODES[codeOf(error) ?? ""];
    if (reason !== undefined) skip(to, reason, errorMessage(error));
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
  const ownUpdateHeld = (picked: Extract<FleetStep, { ok: true }>): boolean => {
    if (picked.to === null) {
      if (picked.blocked !== undefined) {
        skip(
          picked.blocked,
          "fleet-window",
          `no release between ${version} and ${picked.blocked} keeps the fleet within one release`,
        );
      }
      return true;
    }
    const counting = workers.views().some(isCounted);
    if (
      counting &&
      picked.oldestWorker !== undefined &&
      isNewerVersion(picked.oldestWorker, version)
    ) {
      skip(
        picked.to,
        "fleet-window",
        `${picked.to} serves no worker older than ${picked.oldestWorker}`,
      );
      return true;
    }
    return false;
  };
  // why: a launch ends only when the daemon stops or the update fails, so a tick starts it and does not wait for it; the queue refusal lasts until the updater is ready again, found when `start` returns or by the tick a failure starts, and a refused install is skipped.
  const launchOwn = (to: string, joined: WorkerView | undefined): boolean => {
    options.coordinator.refuseQueuing(true);
    refusing = true;
    if (options.coordinator.waitingRequests().length > 0) {
      endRefusal();
      skip(to, "fleet-queue", "a fleet request is waiting for a worker");
      return false;
    }
    const launch = (
      joined === undefined
        ? options.update.start(to)
        : options.update.start(to, { withWorker: true })
    ).then(
      () => undefined,
      (error: unknown) => skipFor(to, error),
    );
    launching = launch;
    void launch
      .then(async () => {
        launching = undefined;
        endRefusal();
        await haltOnOwnFailure();
      })
      .catch(() => undefined);
    return true;
  };
  const releaseUnsent = (): void => {
    for (const id of [...held.keys()].filter((heldId) => !sent.has(heldId))) {
      held.delete(id);
      workers.setHeld(id, false);
    }
  };
  const hold = (view: WorkerView): void => {
    held.set(view.id, clock.now());
    workers.setHeld(view.id, true);
  };
  // why: the worker on the gateway's install is held until idle (ADR 0125 §10).
  const joinedIdle = (view: WorkerView, to: string): boolean => {
    // why: a worker's first status read may land after a tick that counted it, and its refused update must not stand for a busy round.
    if (skipped.get(view.id) === "busy") return false;
    if (!held.has(view.id)) hold(view);
    if (leaseCount(view) === 0) return true;
    if (clock.now() - (held.get(view.id) ?? 0) >= IDLE_WAIT_MS) {
      const message = `worker ${view.id} shares the gateway's install and was leased for 30 minutes`;
      skipWorker(view.id, "busy", message, to);
      held.delete(view.id);
      workers.setHeld(view.id, false);
      skip(to, "busy", message);
    }
    return false;
  };
  const installAllowed = async (to: string, joined: WorkerView | undefined): Promise<boolean> => {
    try {
      await options.update.requireInstall(joined === undefined ? undefined : { withWorker: true });
      return true;
    } catch (error: unknown) {
      skipFor(to, error);
      return false;
    }
  };
  // why: the release the gateway's own update may take now, or none while one is launching or the pick is held.
  const ownPick = (): string | undefined => {
    const kept = options.step();
    if (launching !== undefined || kept?.ok !== true || !options.update.ready()) return undefined;
    const picked = stepFor(kept);
    return ownUpdateHeld(picked) ? undefined : (picked.to ?? undefined);
  };
  const updateSelf = async (): Promise<boolean> => {
    const to = ownPick();
    if (to === undefined) {
      if (!updaterRunning()) releaseUnsent();
      return false;
    }
    const joined = joinedView();
    if (!(await installAllowed(to, joined)) || !live()) {
      releaseUnsent();
      return false;
    }
    // why: the joined worker stays held only while it waits for its leases to end; any other end of the attempt releases it.
    if (joined !== undefined && !joinedIdle(joined, to)) return false;
    if (launchOwn(to, joined)) return true;
    releaseUnsent();
    return false;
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
    releaseAll();
    // why: a halted worker is no longer watched, or the next tick after a resume would halt for it again.
    if (workerId !== null) sent.delete(workerId);
    const current = await file.read();
    if (current.halted !== undefined) {
      record = current;
      return;
    }
    const halted = {
      to,
      workerId,
      reason,
      message: message.slice(0, MESSAGE_MAX),
      at: clock.now(),
    };
    record = { ...current, halted };
    await file.write(record);
    eventBus.emit(
      "fleet.update-halted",
      { to, workerId, reason, message: halted.message },
      "fleet-rollout",
    );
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
  const soaked = (entry: { backAt?: number }, now: number): boolean =>
    entry.backAt !== undefined && now - entry.backAt >= SOAK_MS;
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
    entry: { readonly at: number; backAt?: number },
  ): { readonly reason: FleetHalt["reason"]; readonly message: string } | undefined => {
    const view = workers.view(id);
    const now = clock.now();
    const failure = updateFailure(id, view, entry.at);
    if (failure !== undefined) return { reason: "worker-failed", message: failure };
    if (isBack(view)) entry.backAt ??= now;
    if (soaked(entry, now)) {
      sent.delete(id);
      return undefined;
    }
    if (isBack(view)) return undefined;
    if (entry.backAt !== undefined) {
      return { reason: "worker-unhealthy", message: soakMessage(id, view) };
    }
    return now - entry.at >= HEALTH_MS
      ? {
          reason: "worker-unhealthy",
          message: `worker ${id} was not back on ${version} within 30 minutes`,
        }
      : undefined;
  };
  const checkHealth = async (): Promise<boolean> => {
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
  // why: S1's `pending.from` is the running version only at a start that found the update lost; during a live attempt it is also the running version, so only the first tick reads it as a failure.
  const gatewayFailureOf = (
    current: FleetRolloutRecord,
    starting: boolean,
  ): { readonly to: string; readonly stage: string } | undefined => {
    if (current.failed?.from === version) return current.failed;
    return starting && current.pending?.from === version
      ? { ...current.pending, stage: "installing" }
      : undefined;
  };
  // why: the gateway's own updater writes S1 while the rollout runs, so each tick reads it again; false ends the tick.
  const readRecord = async (): Promise<boolean> => {
    const starting = record === undefined;
    startedThisTick = false;
    const current = await file.read();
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
  const openNow = (): boolean => {
    const minute = options.localMinuteOfDay(clock.now());
    const windowOpen = inWindow(options.window(), minute);
    if (roundEnded(minute, windowOpen)) {
      for (const id of skipped.keys()) workers.setSkip(id, null);
      skipped.clear();
    }
    const asked = record?.now !== undefined && clock.now() - record.now.at < NOW_MS;
    return windowOpen || asked;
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
        !isBack(view) &&
        !behind.some((candidate) => candidate.id === id)
        ? [view]
        : [];
    });
  const releaseSettled = (behind: readonly WorkerView[]): void => {
    for (const [id, heldAt] of held) {
      if (id === joinedView()?.id) continue;
      const view = behind.find((candidate) => candidate.id === id);
      if (view !== undefined && !(leaseCount(view) > 0 && clock.now() - heldAt >= IDLE_WAIT_MS)) {
        continue;
      }
      if (view !== undefined) {
        skipWorker(id, "busy", `worker ${id} was leased for 30 minutes`);
        sent.delete(id);
      }
      held.delete(id);
      workers.setHeld(id, false);
    }
  };
  const announceFinished = async (behind: readonly WorkerView[]): Promise<void> => {
    if (behind.length > 0 || record?.lastUpdate?.to !== version || record.announced === version) {
      return;
    }
    record = { ...(await file.read()), announced: version };
    await file.write(record);
    eventBus.emit(
      "fleet.update-finished",
      { to: version, workers: everSent.size },
      "fleet-rollout",
    );
  };
  const updateOwn = async (): Promise<void> => {
    if (!(await updateSelf()) && launching === undefined) await dropNow();
  };
  const warnStuck = (behind: readonly WorkerView[]): void => {
    const stuck = behind.find((view) => skipped.has(view.id));
    const picked = options.step();
    if (stuck !== undefined && picked?.ok === true && picked.to !== null) {
      skip(
        picked.to,
        "workers-behind",
        `worker ${stuck.id} is behind ${version} and refused its update (${skipped.get(stuck.id)})`,
      );
    }
  };
  const roomFor = (back: readonly WorkerView[], inFlight: number): number => {
    const soaking = back.length > 0 && clock.now() - (firstBackAt ?? 0) < SOAK_MS;
    return Math.max(0, soaking ? 0 : (back.length === 0 ? 1 : maxUnavailable) - inFlight);
  };
  const roll = async (
    behind: readonly WorkerView[],
    back: readonly WorkerView[],
  ): Promise<void> => {
    warnStuck(behind);
    if (back.length > 0) firstBackAt ??= clock.now();
    const inFlight = behind.filter((view) => held.has(view.id));
    for (const view of inFlight) await send(view);
    const room = roomFor(back, inFlight.length);
    for (const view of behind
      .filter((candidate) => !held.has(candidate.id) && !skipped.has(candidate.id))
      .sort(byLeasesThenId)
      .slice(0, room)) {
      if (!live()) return;
      hold(view);
      await send(view);
    }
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
    if (view.drained) return "drained";
    if (!isBehind(view)) return settledState(view, waitingFor);
    if (skipped.has(view.id)) return "skipped";
    if (sent.has(view.id)) return "sent";
    return held.has(view.id) ? "held" : "next";
  };
  // why: a worker that is done, skipped, drained or ahead has no hold a lease count would explain.
  const LEASES_SHOWN: ReadonlySet<string> = new Set(["held", "sent", "next"]);
  const reportedWorker = (view: WorkerView, waitingFor?: string): ReportedWorker => {
    const state = reportedState(view, waitingFor);
    return {
      workerId: view.id,
      version: view.version ?? "",
      state,
      ...present({
        label: view.label,
        skipReason: state === "skipped" ? skipped.get(view.id) : undefined,
        leases: LEASES_SHOWN.has(state) ? leaseCount(view) : undefined,
        heldAt: held.get(view.id),
        sentAt: sent.get(view.id)?.at,
      }),
    };
  };
  const reported = (view: WorkerView): boolean =>
    view.version !== undefined &&
    view.id !== joinedView()?.id &&
    (view.connection !== "disconnected" || sent.has(view.id));
  const reportedStep = (
    listed: readonly ReportedWorker[],
    isHalted: boolean,
    ownPending: boolean,
  ): NonNullable<UpdateStatus["rollout"]>["step"] => {
    if (isHalted) return "halted";
    if (record?.paused === true) return "paused";
    if (listed.some((entry) => ["held", "sent", "next", "skipped"].includes(entry.state))) {
      return workers.views().some(isBack) ? "workers" : "canary";
    }
    return ownPending ? "gateway" : "done";
  };
  const ownUpdateTo = (): string | undefined => {
    const picked = options.step();
    return picked?.ok === true && picked.to !== null ? picked.to : undefined;
  };
  const reportedTo = (haltedTo: string | undefined, ownTo: string | undefined): string =>
    haltedTo ?? ownTo ?? version;
  // why: ADR 0125 §11: what an operator sees of the rollout; the worker on the gateway's install and a disconnected one that was never sent take no part in its steps.
  const report = (): NonNullable<UpdateStatus["rollout"]> => {
    const views = workers
      .views()
      .filter(reported)
      .sort((left, right) => left.id.localeCompare(right.id));
    const halted = record?.halted ?? null;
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
    async now() {
      record = { ...(await file.read()), now: { at: clock.now() } };
      await file.write(record);
    },
    async resume() {
      record = await clearHalt(file);
    },
    report,
    status: () => ({
      halted: record?.halted ?? null,
      held: [...held].map(([workerId, at]) => ({ workerId, at })),
      lastSkip,
      paused: record?.paused === true,
      skipped: [...skipped].map(([workerId, reason]) => ({ workerId, reason })),
    }),
    async pause() {
      const { now: _now, ...kept } = await file.read();
      record = { ...kept, paused: true };
      await file.write(record);
      releaseAll();
    },
    async tick() {
      endRefusal();
      if (!(await readRecord())) return;
      const open = openNow();
      await catchUpIncompatible();
      if (await checkHealth()) return;
      const counted = workers.views().filter(isCounted);
      const lagging = counted.filter(isBehind);
      const behind = [...lagging, ...unsettledSent(lagging)];
      releaseSettled(behind);
      await announceFinished(behind);
      if (!open) {
        // why: a running updater keeps the joined worker's hold, as it will stop that worker.
        if (!updaterRunning()) releaseUnsent();
        return;
      }
      if (behind.length === 0) await updateOwn();
      else {
        // why: a tick that rolls does not attempt the gateway's own update, so the joined worker's wait for its leases ends with it; a running updater keeps its hold, as it will stop that worker.
        if (!updaterRunning()) releaseJoined();
        await roll(behind, counted.filter(isBack));
      }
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
