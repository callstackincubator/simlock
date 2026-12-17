import type { EventBus, EventMap } from "../bus/index.js";
import { DispatchError } from "../dispatch/index.js";
import {
  boundFailureMessage,
  LEASE_FAILURE_MESSAGE_MAX_LENGTH,
} from "../shared/failure-message/index.js";
import type { FleetQueue, FleetWaiter } from "./queue.js";
import type { Rejection } from "./routing/index.js";

export interface FleetFactsOptions {
  readonly eventBus: Pick<EventBus, "emit">;
}

export type FleetEventName =
  | "lease.requested"
  | "lease.queued"
  | "lease.rejected"
  | "queue.changed"
  | "request.dispatched"
  | "request.granted";

export class FleetFacts {
  constructor(private readonly options: FleetFactsOptions) {}

  emit<Event extends FleetEventName>(event: Event, payload: EventMap[Event]): void {
    this.options.eventBus.emit(event, payload, "fleet-lease-coordinator");
  }

  rejected(
    waiter: FleetWaiter,
    reason: EventMap["lease.rejected"]["reason"],
    failedOn?: { readonly code: string; readonly worker: string; readonly message: string },
  ): void {
    this.emit("lease.rejected", {
      requestId: waiter.id,
      requester: waiter.options.requesterId,
      requestSpec: waiter.request,
      reason,
      // why: `worker`, never `workerId`: that key marks an event relayed from a worker (ADR 0014 §6).
      ...failedOn,
    });
  }
}

export interface FleetOutcomesOptions {
  readonly queue: FleetQueue;
  readonly facts: FleetFacts;
  /** why: ADR 0125 §6: from the gateway's own update's start until the daemon's stop or the update's failure, no request queues. */
  readonly refusingQueuing: () => boolean;
}

export class FleetOutcomes {
  constructor(private readonly options: FleetOutcomesOptions) {}

  readonly #held = new WeakSet<FleetWaiter>();

  /**
   * why: ADR 0115 §1: a request whose runtime installs waits in the queue so its timeout and cancel end it, but its `queued` frame and `lease.queued` event are held back until `enqueue` says it truly waits for capacity, on every path that does. While the gateway updates it is refused first, so false means no install starts.
   */
  holdQueued(waiter: FleetWaiter): boolean {
    // why: a request already queued was announced, so it is not held back again; its state still returns to `queued`, which the walk, the announcement and the timer read.
    if (this.refuseQueuing(waiter)) return false;
    const alreadyQueued = this.options.queue.isQueued(waiter);
    const held = this.options.queue.enqueue(waiter, { announce: false });
    if (held && !alreadyQueued) this.#held.add(waiter);
    return held;
  }

  /** why: every way a request comes to wait (the admission, a worker's stale refusal, an install's start or end) goes through `enqueue` or `holdQueued`, so the refusal lives here and no path misses it. */
  refuseQueuing(waiter: FleetWaiter): boolean {
    if (!this.options.refusingQueuing()) return false;
    this.reject(
      waiter,
      new DispatchError("DAEMON_UPDATING", "The gateway is updating"),
      "updating",
    );
    return true;
  }

  enqueue(waiter: FleetWaiter): void {
    if (this.refuseQueuing(waiter)) return;
    const held = this.#held.has(waiter);
    const alreadyQueued = !held && this.options.queue.isQueued(waiter);
    if (this.options.queue.enqueue(waiter) && !alreadyQueued) {
      if (held) {
        this.#held.delete(waiter);
        this.options.queue.notifyProgress(waiter, {
          queuePosition: this.options.queue.positionOf(waiter),
          stage: "queued",
        });
      }
      this.options.facts.emit("lease.queued", {
        queuePosition: this.options.queue.positionOf(waiter),
        requestId: waiter.id,
      });
    }
  }

  reject(
    waiter: FleetWaiter,
    error: Error,
    reason:
      | Rejection["reason"]
      | "no-wait"
      | "cancelled"
      | "timeout"
      | "updating"
      | "lease-id-taken"
      | "worker-failed",
    failedOn?: { readonly code: string; readonly worker: string },
  ): void {
    if (this.options.queue.reject(waiter, error)) {
      this.options.facts.rejected(
        waiter,
        reason,
        failedOn === undefined
          ? undefined
          : {
              ...failedOn,
              message: boundFailureMessage(error.message, LEASE_FAILURE_MESSAGE_MAX_LENGTH),
            },
      );
    }
  }
}
