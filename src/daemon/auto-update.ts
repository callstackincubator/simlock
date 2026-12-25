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
import type { AutoUpdateRecord } from "./auto-update-state.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

type SkipReason = NonNullable<AutoUpdateStatus["lastSkip"]>["reason"];

export type AutoPolicy = "latest" | "patch";

export type AutoPick =
  | {
      readonly ok: true;
      readonly to: string | null;
      readonly blocked?: string;
      readonly oldestWorker?: string;
      readonly nearer?: { readonly to: string; readonly oldestWorker: string };
    }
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
  counted?: readonly string[],
): Promise<AutoPick> {
  try {
    const found = await qualifying(policy, running, minAgeMs, now, npm, signal);
    if (!found.ok) return found;
    const picked =
      counted === undefined
        ? await firstUndeprecated(found.candidates.slice(0, MAX_DEPRECATION_LOOKUPS), npm, signal)
        : await resolveStep(found.candidates, running, counted, npm, signal);
    return picked.ok ? picked : unresolved(policy, picked.message);
  } catch (error: unknown) {
    return unresolved(policy, errorMessage(error));
  }
}

// why: npm 12 prints `npm view simlock time --json` as a one-element array holding the record; npm 10 prints the record itself.
function readPublishTimes(value: unknown) {
  const record = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return z.record(z.string(), z.string()).safeParse(record);
}

type Qualifying =
  | { readonly ok: true; readonly candidates: readonly string[] }
  | { readonly ok: false; readonly message: string };

// why: the releases newer than the running one that the policy allows and that are old enough, newest first.
async function qualifying(
  policy: AutoPolicy,
  running: string,
  minAgeMs: number,
  now: number,
  npm: NpmCli,
  signal: AbortSignal | undefined,
): Promise<Qualifying> {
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
    .sort((left, right) => (isNewerVersion(left, right) ? -1 : 1));
  return { ok: true, candidates };
}

async function firstUndeprecated(
  candidates: readonly string[],
  npm: NpmCli,
  signal: AbortSignal | undefined,
): Promise<AutoPick> {
  for (const version of candidates) {
    const flagged = await npm.field(`simlock@${version}`, "deprecated", signal);
    if (!flagged.ok) return { ok: false, message: flagged.message };
    if (flagged.value === null) return { ok: true, to: version };
  }
  return { ok: true, to: null };
}

const MAX_STEP_LOOKUPS = 20;

interface StepRelease {
  readonly to: string;
  readonly oldestWorker: string;
}

// why: a deprecated release is no step; one that names no `oldestWorker` serves workers from itself on.
async function readStepRelease(
  version: string,
  npm: NpmCli,
  signal?: AbortSignal,
): Promise<{ ok: true; step: StepRelease | null } | { ok: false; message: string }> {
  const flagged = await npm.field(`simlock@${version}`, "deprecated", signal);
  if (!flagged.ok) return { ok: false, message: flagged.message };
  if (flagged.value !== null) return { ok: true, step: null };
  const oldest = await npm.field(`simlock@${version}`, "simlock.oldestWorker", signal);
  if (!oldest.ok) return { ok: false, message: oldest.message };
  return {
    ok: true,
    step: { to: version, oldestWorker: typeof oldest.value === "string" ? oldest.value : version },
  };
}

/**
 * why: I12: the gateway's step is the newest candidate that is not deprecated and whose `oldestWorker` is at or before the gateway's own release (a release that serves no older worker than the gateway's is safe to step to), or with no counted workers the newest not deprecated, kept with its `oldestWorker` and the nearer release that does qualify, for a worker that connects before the gateway steps. Run by the daily check, so no tick runs npm.
 */
async function resolveStep(
  candidates: readonly string[],
  gatewayRelease: string,
  counted: readonly string[],
  npm: NpmCli,
  signal?: AbortSignal,
): Promise<AutoPick> {
  let first: StepRelease | undefined;
  let newest: StepRelease | undefined;
  for (const version of candidates.slice(0, MAX_STEP_LOOKUPS)) {
    const read = await readStepRelease(version, npm, signal);
    if (!read.ok) return read;
    const { step } = read;
    if (step === null) continue;
    newest ??= step;
    if (!isNewerVersion(step.oldestWorker, gatewayRelease)) {
      return first === undefined ? { ok: true, ...step } : { ok: true, ...first, nearer: step };
    }
    if (counted.length === 0) first ??= step;
  }
  return withoutQualifying(first, newest);
}

// why: no candidate serves the gateway's own release; with no counted worker the newest is kept anyway for a fleet that is not there yet, else none is a step and the newest that is not deprecated is named as blocked, with the oldest worker it serves; when every candidate is deprecated nothing is blocked, there is only nothing to step to.
function withoutQualifying(
  first: StepRelease | undefined,
  newest: StepRelease | undefined,
): AutoPick {
  if (first !== undefined) return { ok: true, ...first };
  return newest === undefined
    ? { ok: true, to: null }
    : { ok: true, to: null, blocked: newest.to, oldestWorker: newest.oldestWorker };
}

function unresolved(policy: AutoPolicy, message: string): { ok: false; message: string } {
  return { ok: false, message: `could not resolve simlock@${policy}: ${message}` };
}

export function autoUpdateStatusOf(
  config: Pick<Config, "gateway" | "update">,
  lastSkip: AutoUpdateStatus["lastSkip"] = null,
  lastUpdate: AutoUpdateStatus["lastUpdate"] = null,
  rollout: Pick<AutoUpdateStatus, "halted" | "paused"> = { halted: null, paused: false },
): AutoUpdateStatus {
  const { update } = config;
  return {
    policy: update.auto,
    window: update.window ?? null,
    minAgeMs: update.minAgeMs,
    managedBy: isJoined(config) ? "gateway" : null,
    lastUpdate,
    lastSkip,
    paused: rollout.paused,
    halted: rollout.halted,
  };
}

function isJoined(config: Pick<Config, "gateway">): boolean {
  return config.gateway.url !== undefined && config.gateway.token !== undefined;
}

/** why: S1's `halted` and `paused` are what an operator sees of a rollout the lone worker's own tick shares (I4). */
export function haltOf(record: AutoUpdateRecord): Pick<AutoUpdateStatus, "halted" | "paused"> {
  return { halted: record.halted ?? null, paused: record.paused === true };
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
    | "requireInstall"
    | "newerOnDisk"
    | "startAutomatic"
    | "autoState"
    | "autoFile"
    | "automaticReady"
  >;
  /** why: a component install or removal and a nuke hold no lease, and the update's restart would end one halfway. */
  readonly operatorWorkRunning: () => boolean;
  readonly version: string;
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
const NOW_MS = 24 * 60 * 60_000;
// why: a tick comes every 5 minutes and with each lease that ends, and a check that cannot reach its servers takes up to 20 seconds each time.
const UNRESOLVED_WAIT_MS = 15 * 60_000;

const SKIP_REASONS: Readonly<Record<string, SkipReason>> = {
  UPDATE_UNSUPPORTED_INSTALL: "unsupported-install",
  UPDATE_SHARED_INSTALL: "shared-install",
  UPDATE_RESOLVE_FAILED: "resolve-failed",
  UPDATE_DATABASE_NEWER: "database-newer",
  UPDATE_NOT_VERIFIED: "not-verified",
};
const FAILED_SKIPS: ReadonlySet<SkipReason> = new Set(["failed-before", "not-verified"]);
const REMEDY = "waiting for a newer release or simlock update resume";

export function startAutoUpdate(options: AutoUpdateOptions): AutoUpdate {
  const { clock, config, leasing, coordinator, pick, eventBus, logger } = options;
  let lastSkip: AutoUpdateStatus["lastSkip"] = null;
  // why: these skips name the failure S1 holds, so a resume that clears `failed` ends them at once, before any tick looks again.
  const shownSkip = (): AutoUpdateStatus["lastSkip"] =>
    lastSkip !== null &&
    FAILED_SKIPS.has(lastSkip.reason) &&
    coordinator.autoState().failed === undefined
      ? null
      : lastSkip;
  const status = (): AutoUpdateStatus =>
    autoUpdateStatusOf(
      config,
      shownSkip(),
      coordinator.autoState().lastUpdate ?? null,
      haltOf(coordinator.autoState()),
    );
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
  let unresolved: { readonly to: string; readonly until: number } | undefined;
  const waitsToResolve = (to: string): boolean =>
    unresolved?.to === to &&
    clock.now() < unresolved.until &&
    coordinator.autoState().now === undefined;
  // why: ADR 0147 §4: a release that is not ours stays that, so it is kept as one that failed; it is written before it is said, or a start in between would say it again. A write that fails keeps it in memory, and the skip is said all the same.
  const leaveAlone = async (to: string): Promise<void> => {
    const failed = {
      from: options.version,
      to,
      stage: "installing",
      at: clock.now(),
      notVerified: true,
    } as const;
    try {
      await coordinator.autoFile().update((record) => ({ ...record, failed }));
    } catch (error: unknown) {
      logger.warn("Could not write auto-update.json", { message: errorMessage(error) });
    }
  };
  const skipFor = async (to: string, error: unknown): Promise<boolean> => {
    const reason = error instanceof DispatchError ? SKIP_REASONS[error.code] : undefined;
    if (reason === undefined) return false;
    // why: after a resume the release is tried afresh, and what comes of it is news again, though it is the same.
    lastSkip = shownSkip();
    if (reason === "not-verified") await leaveAlone(to);
    if (reason === "resolve-failed") {
      unresolved = { to, until: clock.now() + UNRESOLVED_WAIT_MS };
    }
    const more = reason === "not-verified" ? ` It is left alone: ${REMEDY}.` : "";
    skip(to, reason, `${errorMessage(error)}${more}`);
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
    unresolved = undefined;
  };
  const note = (stop: Stop): void => {
    if (stop === "other") stoppedOtherwise = true;
    else if (stop !== undefined) busyTo = stop.heldFor;
  };
  const minuteNow = (): number => options.localMinuteOfDay(clock.now());
  const windowOpen = (minute: number): boolean => inWindow(config.update.window, minute);
  // why: S1's `now` counts as an open window only until a tick finds nothing it may start (a skip or no pick), or 24 hours (ADR 0125 §7).
  const dropNow = async (): Promise<void> => {
    if (coordinator.autoState().now === undefined) return;
    await coordinator.autoFile().update(({ now: _now, ...kept }) => kept);
  };
  // why: a person's pause stops a tick; the window, or `now` asked within 24 hours, opens it.
  const startable = (open: boolean): boolean => {
    const stored = coordinator.autoState();
    const asked = stored.now !== undefined && clock.now() - stored.now.at < NOW_MS;
    return stored.paused !== true && (open || asked) && !disposed;
  };
  const halted = (): boolean => disposed || coordinator.autoState().paused === true;
  // why: asked again by `startAutomatic` after each await before the launch, so a pause or a closed window landing in any of them stops the attempt.
  const canStart = (): boolean =>
    startable(windowOpen(minuteNow())) && !options.operatorWorkRunning();
  const installBlocked = async (to: string): Promise<boolean> => {
    try {
      await coordinator.requireInstall(to);
    } catch (error: unknown) {
      if (await skipFor(to, error)) return true;
      throw error;
    }
    return coordinator.newerOnDisk(to);
  };
  const launch = async (to: string): Promise<Stop> => {
    if (await installBlocked(to)) {
      await dropNow();
      return "other";
    }
    if (!canStart()) return options.operatorWorkRunning() ? "other" : undefined;
    if (!(await leasing.holdForUpdateIfIdle())) return { heldFor: to };
    let cancelled: boolean;
    try {
      cancelled = (await coordinator.startAutomatic(to, canStart)) === "cancelled";
    } catch (error: unknown) {
      await leasing.releaseUpdateHold();
      if (halted()) return "other";
      if (!(await skipFor(to, error))) throw error;
      await dropNow();
      return "other";
    }
    if (cancelled) await leasing.releaseUpdateHold();
    return "other";
  };
  // why: the release to start, or undefined after the skip a pick without one or one that failed before makes.
  const releaseOf = (picked: NonNullable<ReturnType<typeof pick>>): string | undefined => {
    if (!picked.ok) {
      skip(null, "resolve-failed", picked.message);
      return undefined;
    }
    const failed = coordinator.autoState().failed;
    if (picked.to !== null && failed !== undefined && !isNewerVersion(picked.to, failed.to)) {
      if (failed.notVerified === true) {
        const why = `${failed.to} is not proved to come from Simlock's own release workflow`;
        skip(picked.to, "not-verified", `${why}; ${REMEDY}`);
      } else {
        skip(picked.to, "failed-before", `${failed.to} failed before (${failed.stage}); ${REMEDY}`);
      }
      return undefined;
    }
    return picked.to ?? undefined;
  };
  const run = async (): Promise<Stop> => {
    const minute = minuteNow();
    const open = windowOpen(minute);
    endRound(minute, open);
    if (!startable(open) || !coordinator.automaticReady()) return undefined;
    const picked = pick();
    if (picked === null) return undefined;
    const to = releaseOf(picked);
    if (to === undefined) {
      await dropNow();
      return "other";
    }
    return waitsToResolve(to) ? "other" : launch(to);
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
