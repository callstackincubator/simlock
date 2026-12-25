import { z } from "zod";

import type { EventBus } from "../bus/index.js";
import type { Config } from "../core/config/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import type { AutoUpdateStatus } from "../contract/index.js";
import type { UpdateHold } from "../leasing/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { NpmCli } from "../ports/service/index.js";
import { DispatchError } from "../dispatch/index.js";
import { inWindow } from "./update-window.js";
import type { Logger } from "../ports/logging/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

type SkipReason = NonNullable<AutoUpdateStatus["lastSkip"]>["reason"];

export type AutoPolicy = "latest" | "patch";

export type AutoPick =
  | { readonly ok: true; readonly to: string | null }
  | { readonly ok: false; readonly message: string };

const MAX_DEPRECATION_LOOKUPS = 3;

// why: a port that rejects (a spawn failure) is an unresolved pick like a failed outcome, so the daily check goes on and re-arms.
export async function pickAutoUpdate(
  policy: AutoPolicy,
  running: string,
  minAgeMs: number,
  now: number,
  npm: NpmCli,
  signal?: AbortSignal,
): Promise<AutoPick> {
  try {
    return await resolvePick(policy, running, minAgeMs, now, npm, signal);
  } catch (error: unknown) {
    return unresolved(policy, errorMessage(error));
  }
}

// why: npm 12 prints `npm view simlock time --json` as a one-element array holding the record; npm 10 prints the record itself.
function readPublishTimes(value: unknown) {
  const record = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return z.record(z.string(), z.string()).safeParse(record);
}

async function resolvePick(
  policy: AutoPolicy,
  running: string,
  minAgeMs: number,
  now: number,
  npm: NpmCli,
  signal: AbortSignal | undefined,
): Promise<AutoPick> {
  const [tag, versions, times] = await Promise.all([
    npm.view("simlock@latest", signal),
    npm.versions(signal),
    npm.times(signal),
  ]);
  if (!tag.ok) return unresolved(policy, tag.message);
  if (!versions.ok) return unresolved(policy, versions.message);
  if (!times.ok) return unresolved(policy, times.message);
  const published = readPublishTimes(times.value);
  const list = z.array(z.string()).safeParse(versions.value);
  if (!published.success || !list.success) return unresolved(policy, "npm's answer was unreadable");
  const [runningMajor, runningMinor] = running.split(".");
  const candidates = list.data
    .filter((version) => !version.includes("-") && isNewerVersion(version, running))
    .filter((version) =>
      policy === "latest"
        ? !isNewerVersion(version, tag.output)
        : version.split(".").slice(0, 2).join(".") === `${runningMajor}.${runningMinor}`,
    )
    .filter((version) => now - Date.parse(published.data[version] ?? "") >= minAgeMs)
    .sort((left, right) => (isNewerVersion(left, right) ? -1 : 1))
    .slice(0, MAX_DEPRECATION_LOOKUPS);
  for (const version of candidates) {
    const flagged = await npm.field(`simlock@${version}`, "deprecated", signal);
    if (!flagged.ok) return unresolved(policy, flagged.message);
    if (flagged.value === null) return { ok: true, to: version };
  }
  return { ok: true, to: null };
}

function unresolved(policy: AutoPolicy, message: string): AutoPick {
  return { ok: false, message: `could not resolve simlock@${policy}: ${message}` };
}

export function autoUpdateStatusOf(
  config: Pick<Config, "gateway" | "update">,
  lastSkip: AutoUpdateStatus["lastSkip"] = null,
  lastUpdate: AutoUpdateStatus["lastUpdate"] = null,
): AutoUpdateStatus {
  const { update } = config;
  return {
    policy: update.auto,
    window: update.window ?? null,
    minAgeMs: update.minAgeMs,
    managedBy: isJoined(config) ? "gateway" : null,
    lastUpdate,
    lastSkip,
    paused: false,
    halted: null,
  };
}

function isJoined(config: Pick<Config, "gateway">): boolean {
  return config.gateway.url !== undefined && config.gateway.token !== undefined;
}

export interface AutoUpdateOptions {
  readonly clock: Clock;
  readonly config: Pick<Config, "gateway" | "update">;
  readonly eventBus: Pick<EventBus, "emit" | "subscribe">;
  readonly localMinuteOfDay: (epochMs: number) => number;
  readonly logger: Logger;
  readonly pick: () => AutoPick | null;
  readonly leasing: Pick<UpdateHold, "holdForUpdateIfIdle" | "releaseUpdateHold">;
  readonly coordinator: Pick<
    UpdateCoordinator,
    "requireInstall" | "newerOnDisk" | "startAutomatic" | "autoState" | "automaticReady"
  >;
  /** why: a component install or removal and a nuke hold no lease, and the update's restart would end one halfway. */
  readonly operatorWorkRunning: () => boolean;
}

export interface AutoUpdate {
  status(): AutoUpdateStatus;
  dispose(): void;
}

export function localMinuteOfDay(epochMs: number): number {
  const date = new Date(epochMs);
  return date.getHours() * 60 + date.getMinutes();
}

// why: how one attempt stopped, as the round's `busy` skip reads it; `undefined` is no attempt at all.
type Stop = { readonly heldFor: string } | "other" | undefined;

const TICK_INTERVAL_MS = 5 * 60_000;

const SKIP_REASONS: Readonly<Record<string, SkipReason>> = {
  UPDATE_UNSUPPORTED_INSTALL: "unsupported-install",
  UPDATE_SHARED_INSTALL: "shared-install",
  UPDATE_RESOLVE_FAILED: "resolve-failed",
};

export function startAutoUpdate(options: AutoUpdateOptions): AutoUpdate {
  const { clock, config, leasing, coordinator, pick, eventBus, logger } = options;
  let lastSkip: AutoUpdateStatus["lastSkip"] = null;
  const status = (): AutoUpdateStatus =>
    autoUpdateStatusOf(config, lastSkip, coordinator.autoState().lastUpdate ?? null);
  if (isJoined(config)) return { status, dispose: () => undefined };
  let timer: TimerHandle | undefined;
  let disposed = false;
  let attempting = false;
  // why: a lease end that arrives while an attempt runs may follow its hold check, so the attempt runs once more when it ends.
  let again = false;
  // why: a repeat of the same skip changes nothing a reader sees, so it emits nothing.
  const skip = (to: string | null, reason: SkipReason, message: string): void => {
    if (lastSkip?.reason === reason && lastSkip.to === to) return;
    lastSkip = { to, reason, message: message.slice(0, 2000), at: clock.now() };
    eventBus.emit(
      "daemon.update-skipped",
      { to, reason, message: lastSkip.message },
      "auto-update",
    );
  };
  const skipFor = (to: string, error: unknown): boolean => {
    const reason = error instanceof DispatchError ? SKIP_REASONS[error.code] : undefined;
    if (reason === undefined) return false;
    skip(to, reason, errorMessage(error));
    return true;
  };
  // why: a round is one window, or one local day with no window; it ends in a `busy` skip only when held leases stopped at least one attempt and nothing else stopped any.
  let busyTo: string | null = null;
  let stoppedOtherwise = false;
  let lastMinute: number | null = null;
  let wasOpen = false;
  const roundEnded = (minute: number, open: boolean): boolean => {
    const ended =
      config.update.window === undefined
        ? lastMinute !== null && minute < lastMinute
        : wasOpen && !open;
    lastMinute = minute;
    wasOpen = open;
    return ended;
  };
  const endRound = (minute: number, open: boolean): void => {
    if (!roundEnded(minute, open)) return;
    if (busyTo !== null && !stoppedOtherwise) {
      skip(
        busyTo,
        "busy",
        config.update.window === undefined
          ? "leases were held all day"
          : "leases were held for the whole window",
      );
    }
    busyTo = null;
    stoppedOtherwise = false;
  };
  const note = (stop: Stop): void => {
    if (stop === "other") stoppedOtherwise = true;
    else if (stop !== undefined) busyTo = stop.heldFor;
  };
  const minuteNow = (): number => options.localMinuteOfDay(clock.now());
  const windowOpen = (minute: number): boolean => inWindow(config.update.window, minute);
  const canStart = (): boolean =>
    !disposed && windowOpen(minuteNow()) && !options.operatorWorkRunning();
  const installBlocked = async (to: string): Promise<boolean> => {
    try {
      await coordinator.requireInstall();
    } catch (error: unknown) {
      if (skipFor(to, error)) return true;
      throw error;
    }
    return coordinator.newerOnDisk(to);
  };
  const launch = async (to: string): Promise<Stop> => {
    if (await installBlocked(to)) return "other";
    if (!canStart()) return options.operatorWorkRunning() ? "other" : undefined;
    if (!(await leasing.holdForUpdateIfIdle())) return { heldFor: to };
    let cancelled: boolean;
    try {
      cancelled = (await coordinator.startAutomatic(to, canStart)) === "cancelled";
    } catch (error: unknown) {
      await leasing.releaseUpdateHold();
      if (disposed || skipFor(to, error)) return "other";
      throw error;
    }
    if (cancelled) await leasing.releaseUpdateHold();
    return "other";
  };
  const run = async (): Promise<Stop> => {
    const minute = minuteNow();
    const open = windowOpen(minute);
    endRound(minute, open);
    if (!open || disposed || !coordinator.automaticReady()) return undefined;
    const picked = pick();
    if (picked === null) return undefined;
    if (!picked.ok) {
      skip(null, "resolve-failed", picked.message);
      return "other";
    }
    const to = picked.to;
    if (to === null) return "other";
    const failed = coordinator.autoState().failed;
    if (failed !== undefined && !isNewerVersion(to, failed.to)) {
      skip(
        to,
        "failed-before",
        `${failed.to} failed before (${failed.stage}); waiting for a newer release`,
      );
      return "other";
    }
    return launch(to);
  };
  const attempt = async (): Promise<void> => {
    if (attempting) {
      again = true;
      return;
    }
    attempting = true;
    try {
      do {
        again = false;
        try {
          note(await run());
        } catch (error: unknown) {
          note("other");
          logger.warn("The automatic update failed to start", { message: errorMessage(error) });
        }
      } while (again && !disposed);
    } finally {
      attempting = false;
    }
  };
  const tick = async (): Promise<void> => {
    await attempt();
    if (!disposed) timer = clock.setTimer(TICK_INTERVAL_MS, () => void tick());
  };
  timer = clock.setTimer(TICK_INTERVAL_MS, () => void tick());
  const leaseEnded = (): void => {
    void attempt();
  };
  // why: a queued request that leaves (cancelled, timed out, refused) can be the last thing that kept the worker busy, and it ends no lease.
  const unsubscribe = [
    eventBus.subscribe("lease.released", leaseEnded),
    eventBus.subscribe("lease.expired", leaseEnded),
    eventBus.subscribe("lease.rejected", leaseEnded),
  ];
  return {
    status,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const off of unsubscribe) off();
      if (timer !== undefined) clock.cancel(timer);
    },
  };
}
