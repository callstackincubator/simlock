import { capacityReasonSchema } from "../contract/index.js";
import type { DispatchError } from "../dispatch/index.js";
import type { FleetViews } from "./fleet-ports.js";
import type { FleetWaiter } from "./queue.js";
import type { RoutableRequest, RoutingPolicy, WorkerExplanation } from "./routing.js";
import { type CapacityReason, viewLoadKey, type WorkerReason } from "./routing/index.js";
import type { WorkerView } from "./worker-registry.js";

export type WorkerEntry = WorkerReason & { readonly workerId: string };

export interface Refusal {
  readonly key: string;
  readonly capacityReason?: CapacityReason;
  readonly provisionFailure?: DispatchError;
}

const CANNOT_SERVE_REASONS: Readonly<Record<string, WorkerReason["reason"]>> = {
  CAPABILITY_MISSING: "capability-missing",
  NO_DRIVER: "no-driver",
  RUNTIME_MISSING: "runtime-missing",
  UNKNOWN_MODEL: "unknown-model",
  UNKNOWN_BASELINE: "no-baseline",
  BASELINE_MISMATCH: "baseline-mismatch",
  BASELINE_STALE: "baseline-stale",
  MODE_UNAVAILABLE: "mode-unavailable",
};

export interface FleetRefusalsOptions {
  readonly routing: Pick<RoutingPolicy, "explain">;
  readonly views: Pick<FleetViews, "views">;
  /** why: the version a worker's live session negotiated, or undefined while it has none; a too-old memo ends when it changes. */
  readonly sessionVersion: (workerId: string) => number | undefined;
}

interface TooOld {
  readonly refusal: DispatchError;
  readonly version: number;
}

export class FleetRefusals {
  readonly #refusals = new WeakMap<FleetWaiter, Map<string, Refusal>>();
  readonly #cannotServe = new WeakMap<FleetWaiter, Map<string, DispatchError>>();
  readonly #tooOld = new WeakMap<FleetWaiter, Map<string, TooOld>>();

  constructor(private readonly options: FleetRefusalsOptions) {}

  cannotServe(waiter: FleetWaiter): ReadonlyMap<string, DispatchError> | undefined {
    return this.#cannotServe.get(waiter);
  }

  /** why: ADR 0126 §4: the workers whose session version still is the one that refused this request as bad, in the order they refused; none when no such refusal holds. */
  tooOld(waiter: FleetWaiter): ReadonlyMap<string, DispatchError> | undefined {
    const held = this.#tooOld.get(waiter);
    if (held === undefined) return undefined;
    const current = new Map<string, DispatchError>();
    for (const [workerId, memo] of held) {
      const version = this.options.sessionVersion(workerId);
      // why: a new session has been read once `catalogReadAt` is set again; until then the worker is not ready to take the request, and ending the memo would end the request for lack of a worker.
      const readThisSession =
        this.options.views.views().find((view) => view.id === workerId)?.catalogReadAt !==
        undefined;
      if (version === undefined || version === memo.version || !readThisSession) {
        current.set(workerId, memo.refusal);
      }
    }
    return current.size === 0 ? undefined : current;
  }

  refusals(waiter: FleetWaiter): ReadonlyMap<string, Refusal> | undefined {
    return this.#refusals.get(waiter);
  }

  // why: the first failing check wins, in the order the spec lists: a filter reason, an unreachable target, a cannot-serve memo, a refusal at the current view, a claim this pass, a rank zero reason, else not-chosen.
  reasonsFor(
    waiter: FleetWaiter,
    request: RoutableRequest,
    views: readonly WorkerView[],
    options: {
      readonly claimed?: (workerId: string) => boolean;
      readonly unreachable?: string;
    } = {},
  ): readonly WorkerEntry[] {
    const explained = new Map(
      this.options.routing.explain(request, views).map((entry) => [entry.workerId, entry]),
    );
    return views.map((view): WorkerEntry => ({
      ...this.#reasonFor(waiter, view, explained.get(view.id), options),
      workerId: view.id,
    }));
  }

  #reasonFor(
    waiter: FleetWaiter,
    view: WorkerView,
    entry: WorkerExplanation | undefined,
    options: { readonly claimed?: (workerId: string) => boolean; readonly unreachable?: string },
  ): WorkerReason {
    if (entry?.filter !== undefined) return entry.filter;
    if (options.unreachable === view.id) return { reason: "disconnected" };
    const claimed = options.claimed?.(view.id) === true;
    return (
      this.#cannotServeReason(waiter, view.id) ??
      this.#tooOldReason(waiter, view.id) ??
      this.#refusedReason(waiter, view, entry?.zero) ??
      passedOver(claimed, entry?.zero)
    );
  }

  #cannotServeReason(waiter: FleetWaiter, workerId: string): WorkerReason | undefined {
    const code = this.#cannotServe.get(waiter)?.get(workerId)?.code;
    const reason = code === undefined ? undefined : CANNOT_SERVE_REASONS[code];
    return reason === undefined ? undefined : { reason };
  }

  #tooOldReason(waiter: FleetWaiter, workerId: string): WorkerReason | undefined {
    return this.tooOld(waiter)?.has(workerId) === true ? { reason: "worker-too-old" } : undefined;
  }

  #refusedReason(
    waiter: FleetWaiter,
    view: WorkerView,
    zero: WorkerReason | undefined,
  ): WorkerReason | undefined {
    if (!this.refused(waiter, view)) return undefined;
    const refusal = this.#refusals.get(waiter)?.get(view.id);
    // why: a failed provision is no capacity refusal; the worker lists as one that passed every check.
    if (refusal?.provisionFailure !== undefined) return undefined;
    const capacityReason = refusal?.capacityReason ?? zero?.capacityReason;
    return capacityReason === undefined ? { reason: "full" } : { capacityReason, reason: "full" };
  }

  rememberCannotServe(waiter: FleetWaiter, workerId: string, refusal: DispatchError): void {
    const refusals = this.#cannotServe.get(waiter) ?? new Map<string, DispatchError>();
    refusals.set(workerId, refusal);
    this.#cannotServe.set(waiter, refusals);
  }

  rememberTooOld(
    waiter: FleetWaiter,
    workerId: string,
    version: number,
    refusal: DispatchError,
  ): void {
    const held = this.#tooOld.get(waiter) ?? new Map<string, TooOld>();
    // why: delete first so the map's order is the order the workers refused in; the last refusal ends a request that will not wait.
    held.delete(workerId);
    held.set(workerId, { refusal, version });
    this.#tooOld.set(waiter, held);
  }

  rememberRefusal(
    waiter: FleetWaiter,
    workerId: string,
    detail: {
      readonly capacityReason?: CapacityReason | undefined;
      readonly provisionFailure?: DispatchError;
    } = {},
  ): void {
    const view = this.options.views.views().find((worker) => worker.id === workerId);
    if (view === undefined) return;
    const refusals = this.#refusals.get(waiter) ?? new Map<string, Refusal>();
    // why: delete first so the map's order is the order the workers answered in; the last failure ends the request.
    refusals.delete(workerId);
    refusals.set(workerId, {
      key: viewLoadKey(view),
      ...(detail.capacityReason === undefined ? {} : { capacityReason: detail.capacityReason }),
      ...(detail.provisionFailure === undefined
        ? {}
        : { provisionFailure: detail.provisionFailure }),
    });
    this.#refusals.set(waiter, refusals);
  }

  refused(waiter: FleetWaiter, worker: WorkerView): boolean {
    const refusals = this.#refusals.get(waiter);
    const key = refusals?.get(worker.id)?.key;
    if (key === undefined) return false;
    if (key === viewLoadKey(worker)) return true;
    // why: a device unplugged and plugged back in returns the view to the key it was refused at; the refusal must end at the first change.
    refusals?.delete(worker.id);
    return false;
  }
}

// why: a relayed error's details are a claim; only a value of the contract's enum is kept.
export function refusedCapacityReason(details: unknown): Refusal["capacityReason"] {
  const parsed = capacityReasonSchema.safeParse(
    typeof details === "object" && details !== null && "capacityReason" in details
      ? details.capacityReason
      : undefined,
  );
  return parsed.success ? parsed.data : undefined;
}

// why: a worker claimed earlier in the walk, or one nothing else names, lost to the worker picked.
function passedOver(claimed: boolean, zero: WorkerReason | undefined): WorkerReason {
  return claimed || zero === undefined ? { reason: "not-chosen" } : zero;
}
