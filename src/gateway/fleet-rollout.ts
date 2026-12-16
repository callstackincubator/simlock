import type { EventBus } from "../bus/index.js";
import { inWindow } from "../core/config/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import type { AutoUpdateStatus } from "../contract/index.js";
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
    }
  | { readonly ok: false; readonly message: string };

/** why: the gateway's own update runs in the daemon's coordinator; the composition hands the rollout this narrow seam. */
export interface GatewayOwnUpdate {
  ready(): boolean;
  requireInstall(): Promise<void>;
  start(to: string): Promise<boolean>;
}

export interface FleetRolloutOptions {
  readonly clock: Clock;
  readonly coordinator: Pick<FleetLeaseCoordinator, "refuseQueuing" | "waitingRequests">;
  readonly directory: Pick<WorkerDirectory, "target">;
  readonly eventBus: Pick<EventBus, "emit">;
  readonly file: FleetRolloutFile;
  readonly localMinuteOfDay: (epochMs: number) => number;
  readonly window: () => string | undefined;
  readonly maxUnavailable: number;
  readonly step: () => FleetStep | null;
  readonly update: GatewayOwnUpdate;
  readonly version: string;
  readonly workers: Pick<WorkerRegistry, "setHeld" | "view" | "views">;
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
  status(): FleetRolloutStatus;
  tick(): Promise<void>;
}

function leaseCount(view: WorkerView): number {
  return view.leases?.length ?? 0;
}

const SOAK_MS = 10 * 60_000;
const IDLE_WAIT_MS = 30 * 60_000;
const HEALTH_MS = 30 * 60_000;
// why: above the worker's own npm `view` and `root -g` (30 s each), as `worker.update`'s bound is; at it the call counts as sent and the next tick reads the view (ADR 0125, I6).
const UPDATE_BOUND_MS = 90_000;
const SKIP_MESSAGE_MAX = 2000;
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
  const sent = new Map<string, { readonly at: number; backAt?: number }>();
  const everSent = new Set<string>();
  let firstBackAt: number | undefined;
  const send = async (view: WorkerView): Promise<void> => {
    if (sent.has(view.id) || leaseCount(view) > 0) return;
    startedThisTick = true;
    sent.set(view.id, { at: clock.now() });
    everSent.add(view.id);
    try {
      await within(UPDATE_BOUND_MS, directory.target(view.id)?.client()?.updateDaemon({ version }));
    } catch (error: unknown) {
      sent.delete(view.id);
      everSent.delete(view.id);
      const code = isSimlockError(error) ? error.code : undefined;
      const reason = code === undefined ? undefined : SKIPPING_CODES[code];
      if (reason !== undefined) {
        skipped.set(view.id, reason);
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
  let lastSkip: AutoUpdateStatus["lastSkip"] = null;
  // why: a repeat of the same skip changes nothing a reader sees, so it emits nothing.
  const skip = (to: string | null, reason: SkipReason, message: string): void => {
    if (lastSkip?.reason === reason && lastSkip.to === to) return;
    lastSkip = { to, reason, message: message.slice(0, SKIP_MESSAGE_MAX), at: clock.now() };
    eventBus.emit(
      "daemon.update-skipped",
      { to, reason, message: lastSkip.message },
      "fleet-rollout",
    );
  };
  let launching: Promise<void> | undefined;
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
  // why: a launch ends only when the daemon stops or the update fails, so a tick starts it and does not wait for it; a throw before the launch ends the refusal and a refused install is skipped.
  const updateSelf = async (): Promise<boolean> => {
    const picked = options.step();
    if (launching !== undefined || picked?.ok !== true || !options.update.ready()) return false;
    if (picked.to === null) {
      if (picked.blocked !== undefined) {
        skip(
          picked.blocked,
          "fleet-window",
          `no release between ${version} and ${picked.blocked} keeps the fleet within one release`,
        );
      }
      return false;
    }
    const { to } = picked;
    const counting = workers
      .views()
      .some((view) => view.connection === "connected" && !view.drained);
    if (
      counting &&
      picked.oldestWorker !== undefined &&
      isNewerVersion(picked.oldestWorker, version)
    ) {
      skip(to, "fleet-window", `${to} serves no worker older than ${picked.oldestWorker}`);
      return false;
    }
    try {
      await options.update.requireInstall();
    } catch (error: unknown) {
      skipFor(to, error);
      return false;
    }
    options.coordinator.refuseQueuing(true);
    if (options.coordinator.waitingRequests().length > 0) {
      options.coordinator.refuseQueuing(false);
      skip(to, "fleet-queue", "a fleet request is waiting for a worker");
      return false;
    }
    launching = options.update.start(to).then(
      () => undefined,
      (error: unknown) => skipFor(to, error),
    );
    void launching.finally(() => {
      launching = undefined;
      if (options.update.ready()) options.coordinator.refuseQueuing(false);
    });
    return true;
  };
  const hold = (view: WorkerView): void => {
    held.set(view.id, clock.now());
    workers.setHeld(view.id, true);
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
    record = {
      ...(await file.read()),
      halted: { to, workerId, reason, message, at: clock.now() },
    };
    await file.write(record);
    eventBus.emit("fleet.update-halted", { to, workerId, reason, message }, "fleet-rollout");
  };
  // why: a sent worker must be back on the gateway's version within 30 minutes and then stay connected for the 10-minute soak (ADR 0125 §7); a worker past both is no longer watched.
  const checkHealth = async (): Promise<boolean> => {
    for (const [id, entry] of sent) {
      const view = workers.view(id);
      const now = clock.now();
      const failed = view?.lastUpdateFailure;
      if (
        failed !== undefined &&
        failed !== null &&
        failed.to === version &&
        failed.at >= entry.at
      ) {
        await halt(
          "worker-failed",
          id,
          `worker ${id} failed to update (${failed.stage}): ${failed.message}`,
        );
        return true;
      }
      if (view?.connection === "connected" && view.version === version) {
        entry.backAt ??= now;
        if (now - entry.backAt >= SOAK_MS) sent.delete(id);
      } else if (entry.backAt !== undefined) {
        if (now - entry.backAt >= SOAK_MS) {
          sent.delete(id);
          continue;
        }
        await halt(
          "worker-unhealthy",
          id,
          `worker ${id} disconnected within 10 minutes of updating to ${version}`,
        );
        return true;
      } else if (now - entry.at >= HEALTH_MS) {
        await halt(
          "worker-unhealthy",
          id,
          `worker ${id} was not back on ${version} within 30 minutes`,
        );
        return true;
      }
    }
    return false;
  };
  return {
    async now() {
      record = { ...(await file.read()), now: { at: clock.now() } };
      await file.write(record);
    },
    // why: a resume also drops the gateway's own `failed`, or the next tick would read it as a new failure and halt again (S1).
    async resume() {
      const { halted: _halted, paused: _paused, failed: _failed, ...kept } = await file.read();
      record = kept;
      await file.write(record);
    },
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
      const starting = record === undefined;
      startedThisTick = false;
      // why: the gateway's own updater writes S1 while the rollout runs, so each tick reads it again.
      record = await file.read();
      if (record.halted !== undefined || record.paused === true) {
        releaseAll();
        return;
      }
      // why: S1's `pending.from` is the running version only at a start that found the update lost; during a live attempt it is also the running version, so only the first tick reads it as a failure.
      const gatewayFailure =
        record.failed?.from === version
          ? record.failed
          : starting && record.pending?.from === version
            ? { ...record.pending, stage: "installing" }
            : undefined;
      if (gatewayFailure !== undefined) {
        await halt(
          "gateway-failed",
          null,
          `the gateway failed to update to ${gatewayFailure.to} (${gatewayFailure.stage})`,
          gatewayFailure.to,
        );
        return;
      }
      const isBehind = (view: WorkerView): boolean =>
        view.version !== undefined && isNewerVersion(version, view.version);
      const minute = options.localMinuteOfDay(clock.now());
      const windowOpen = inWindow(options.window(), minute);
      if (roundEnded(minute, windowOpen)) skipped.clear();
      const asked = record.now !== undefined && clock.now() - record.now.at < NOW_MS;
      const open = windowOpen || asked;
      // why: an incompatible worker serves nothing and is asked only `daemon.update`, so it is caught up at once, apart from the rollout's steps (ADR 0125 §6).
      for (const view of workers.views()) {
        if (view.connection !== "incompatible") continue;
        if (view.drained || !isBehind(view)) sent.delete(view.id);
        else await send(view);
      }
      if (await checkHealth()) return;
      const counted = workers
        .views()
        .filter((view) => view.connection === "connected" && !view.drained);
      const behind = counted.filter(isBehind);
      const back = counted.filter((view) => view.version === version);
      for (const [id, heldAt] of held) {
        const view = behind.find((candidate) => candidate.id === id);
        if (view !== undefined && !(leaseCount(view) > 0 && clock.now() - heldAt >= IDLE_WAIT_MS)) {
          continue;
        }
        if (view !== undefined) {
          skipped.set(id, "busy");
          sent.delete(id);
        }
        held.delete(id);
        workers.setHeld(id, false);
      }
      if (
        behind.length === 0 &&
        record.lastUpdate?.to === version &&
        record.announced !== version
      ) {
        record = { ...(await file.read()), announced: version };
        await file.write(record);
        eventBus.emit(
          "fleet.update-finished",
          { to: version, workers: everSent.size },
          "fleet-rollout",
        );
      }
      if (!open) {
        for (const id of [...held.keys()].filter((heldId) => !sent.has(heldId))) {
          held.delete(id);
          workers.setHeld(id, false);
        }
        return;
      }
      if (behind.length === 0) {
        if (!(await updateSelf()) && launching === undefined) await dropNow();
        return;
      }
      const stuck = behind.find((view) => skipped.has(view.id));
      const picked = options.step();
      if (stuck !== undefined && picked?.ok === true && picked.to !== null) {
        skip(
          picked.to,
          "workers-behind",
          `worker ${stuck.id} is behind ${version} and refused its update (${skipped.get(stuck.id)})`,
        );
      }
      if (back.length > 0) firstBackAt ??= clock.now();
      const inFlight = behind.filter((view) => held.has(view.id));
      for (const view of inFlight) await send(view);
      const soaking = back.length > 0 && clock.now() - (firstBackAt ?? 0) < SOAK_MS;
      const room = soaking ? 0 : (back.length === 0 ? 1 : maxUnavailable) - inFlight.length;
      for (const view of behind
        .filter((candidate) => !held.has(candidate.id) && !skipped.has(candidate.id))
        .sort(byLeasesThenId)
        .slice(0, Math.max(0, room))) {
        hold(view);
        await send(view);
      }
      if (!startedThisTick && behind.every((view) => skipped.has(view.id))) await dropNow();
    },
  };
}

export interface FleetRolloutTicksOptions {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly rollout: Pick<FleetRollout, "tick">;
  readonly workers: Pick<WorkerRegistry, "onViewsChanged">;
}

const TICK_INTERVAL_MS = 5 * 60_000;

// why: a tick runs on the clock and on each view change, one at a time; a change that arrives during a tick runs one more after it, since the tick may have read the view before it.
export function startFleetRolloutTicks(options: FleetRolloutTicksOptions): {
  dispose(): void;
} {
  const { clock, logger, rollout, workers } = options;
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
  return {
    dispose: () => {
      disposed = true;
      unsubscribe();
      clock.cancel(timer);
    },
  };
}
