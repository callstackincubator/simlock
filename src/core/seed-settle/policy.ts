import type { Platform } from "../../driver-api/index.js";

export const CHECK_INTERVAL_MS = 5 * 60_000;
/** why: ADR 0107 §1: a lease's boot or a deleted device leaves the host busy for a short while; this long after the last one the worker counts as quiet. */
const QUIET_AFTER_ACTIVITY_MS = 60_000;
/** why: ADR 0107 §1: a device that booted this recently is still settling itself, and a settle beside it would compete with it. */
const QUIET_AFTER_BOOT_MS = 5 * 60_000;
/** why: ADR 0119 §3: an early settle beside leases saves its copy this long after it is ready, idle or not, so an image that never goes idle does not hold a slot for 15 minutes. */
export const EARLY_SETTLE_CAP_MS = 5 * 60_000;

export interface SettleCandidate {
  readonly platform: Platform;
  readonly sourceId: string;
  readonly leases: number;
  /** why: ADR 0119 §1: its driver settles early, so the quiet rule does not hold it back. */
  readonly early: boolean;
  /** why: a failed settle keeps its seed out of the background until this time. */
  readonly failedUntil?: number;
}

export interface OperatorWait {
  readonly platform: Platform;
  readonly specKey: string;
  /** why: set once the seed is known; a call is matched to the settle running on it. */
  readonly sourceId?: string;
}

export interface SettleView {
  readonly candidates: readonly SettleCandidate[];
  readonly operator: readonly OperatorWait[];
  readonly running: boolean;
  readonly underWay: number;
  /** why: ADR 0119 §2: a lease request for a virtual device is open, so it goes before any background settle. */
  readonly leaseWaiting: boolean;
  /** why: ADR 0122 §2: the worker's gateway drained it, so no background settle starts and no seed is listed; an operator's call goes on. */
  readonly drained: boolean;
  /** why: the later of the moment boot activity last dropped to zero and the moment a virtual device last left the registry. */
  readonly lastActivityAt?: number;
  /** why: when each virtual device that exists now booted, for the devices the settler saw boot. */
  readonly bootedAt: readonly number[];
  readonly now: number;
  readonly pressure: "none" | "warming-paused" | "new-devices-paused";
  readonly diskFreeBytes: number;
  readonly freeBytesThreshold: number;
}

export type SettleDecision =
  | {
      readonly kind: "wait";
      readonly reason:
        | "settle-running"
        | "drained"
        | "busy"
        | "lease-waiting"
        | "quiet"
        | "memory-pressure"
        | "disk-pressure"
        | "no-candidate";
    }
  | {
      readonly kind: "settle";
      readonly platform: Platform;
      readonly operator: boolean;
      /** why: ADR 0119 §3: chosen while the quiet rule did not hold, so the driver saves after `EARLY_SETTLE_CAP_MS`. */
      readonly early: boolean;
      readonly sourceId?: string;
      readonly specKey?: string;
    };

/**
 * why: ADR 0090 §2 as one pure function, so the settler holds only the mechanism. The gates come
 * first and the candidates are only looked for when they are open: a wait other than
 * `no-candidate` means the settler lists no source at all. An operator's kind goes first and
 * skips the quiet rule (ADR 0090 §4).
 */
export function nextSettle(view: SettleView): SettleDecision {
  const closed = closedGate(view);
  if (closed !== undefined) return { kind: "wait", reason: closed };
  const operator = view.operator[0];
  if (operator !== undefined) {
    return {
      kind: "settle",
      early: false,
      operator: true,
      platform: operator.platform,
      specKey: operator.specKey,
      ...(operator.sourceId === undefined ? {} : { sourceId: operator.sourceId }),
    };
  }
  if (view.drained) return { kind: "wait", reason: "drained" };
  if (view.underWay > 0) return { kind: "wait", reason: "busy" };
  if (view.leaseWaiting) return { kind: "wait", reason: "lease-waiting" };
  const quiet = quietAt(view) <= view.now;
  const best = mostLeased(view, quiet);
  if (best === undefined) return { kind: "wait", reason: quiet ? "no-candidate" : "quiet" };
  return {
    kind: "settle",
    early: !quiet,
    operator: false,
    platform: best.platform,
    sourceId: best.sourceId,
  };
}

/** why: the candidate with the most leases that is out of its failure delay; while the worker is not quiet only an early one counts (ADR 0119 §1). */
function mostLeased(view: SettleView, quiet: boolean): SettleCandidate | undefined {
  let best: SettleCandidate | undefined;
  for (const candidate of view.candidates) {
    if (candidate.failedUntil !== undefined && candidate.failedUntil > view.now) continue;
    if (!quiet && !candidate.early) continue;
    if (best === undefined || candidate.leases > best.leases) best = candidate;
  }
  return best;
}

/** why: ADR 0107 §1: the earliest moment the quiet rule passes, so the settler arms its next check for it. */
export function quietAt(view: Pick<SettleView, "lastActivityAt" | "bootedAt">): number {
  let at = view.lastActivityAt === undefined ? 0 : view.lastActivityAt + QUIET_AFTER_ACTIVITY_MS;
  for (const booted of view.bootedAt) at = Math.max(at, booted + QUIET_AFTER_BOOT_MS);
  return at;
}

function closedGate(
  view: SettleView,
): "settle-running" | "memory-pressure" | "disk-pressure" | undefined {
  if (view.running) return "settle-running";
  if (view.pressure !== "none") return "memory-pressure";
  if (view.diskFreeBytes < view.freeBytesThreshold) return "disk-pressure";
  return undefined;
}
