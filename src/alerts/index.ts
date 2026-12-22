import type { EventBus, EventEnvelope } from "../bus/index.js";
import type { AlertDestination } from "../core/config/index.js";
import { ALERT_EVENTS, type AlertEventName } from "../core/config/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { WebhookPoster } from "../ports/http/index.js";
import { DestinationQueue } from "./queue.js";
import { type AlertTestResult, sendTest } from "./sample.js";

export type { AlertTestResult };

export interface Alerts {
  test(destination: string): Promise<AlertTestResult>;
  stop(): void;
}

export function createAlerts(options: {
  destinations: readonly AlertDestination[];
  eventBus: EventBus;
  poster: WebhookPoster;
  clock: Clock;
  idGenerator: IdGenerator;
  logger: Logger;
  version: string;
  /** why: whether a name is one the gateway republishes from a worker; the alerts module may not import the gateway, so `main.ts` hands the rule in. */
  isRelayedName(name: string): boolean;
  workerLabel(workerId: string): string | undefined;
}): Alerts {
  const { destinations, eventBus, poster, clock, idGenerator, logger, version } = options;
  const workerLabel = (workerId: string): string => options.workerLabel(workerId) ?? workerId;
  const stopController = new AbortController();
  const queues = destinations.map(
    (destination) =>
      new DestinationQueue({ destination, poster, clock, logger, version, workerLabel }),
  );

  // why: ADR 0109 §6: an event a worker emitted before its latest connect reaches the bus only as a caught-up one, and the operator was told of that stretch by the disconnect, so it is in the history and sends no alert.
  const connectedAt = new Map<string, number>();
  const isStale = (name: string, envelope: EventEnvelope): boolean => {
    if (!options.isRelayedName(name)) return false;
    const workerId = (envelope.payload as { workerId?: unknown } | null)?.workerId;
    if (typeof workerId !== "string") return false;
    const since = connectedAt.get(workerId);
    return since !== undefined && envelope.timestamp < since;
  };
  const listed = (name: string) =>
    destinations.some((destination) => (destination.events as readonly string[]).includes(name));
  const subscribed = ALERT_EVENTS.filter(listed);
  const names: readonly AlertEventName[] =
    destinations.length > 0 && !subscribed.includes("worker.connected")
      ? [...subscribed, "worker.connected"]
      : subscribed;
  const unsubscribes = names.map((name) =>
    eventBus.subscribe(name, (envelope) => {
      if (name === "worker.connected") {
        const workerId = (envelope.payload as { workerId?: unknown } | null)?.workerId;
        if (typeof workerId === "string") connectedAt.set(workerId, envelope.timestamp);
      }
      if (isStale(name, envelope)) return;
      for (const queue of queues) {
        if (queue.destination.events.includes(name)) queue.enqueue(envelope);
      }
    }),
  );

  return {
    test(name) {
      if (stopController.signal.aborted) return Promise.resolve({ ok: false, reason: "stopped" });
      const destination = destinations.find((each) => each.name === name);
      if (destination === undefined)
        return Promise.resolve({ ok: false, reason: "unknown-destination" });
      return sendTest({
        destination,
        poster,
        clock,
        idGenerator,
        stopSignal: stopController.signal,
        version,
        workerLabel,
      });
    },
    stop() {
      stopController.abort();
      for (const unsubscribe of unsubscribes) unsubscribe();
      const discarded: Record<string, number> = {};
      for (const queue of queues) {
        const count = queue.stop();
        if (count > 0) discarded[queue.destination.name] = count;
      }
      if (Object.keys(discarded).length > 0) logger.info("Alerts discarded at stop", { discarded });
    },
  };
}
