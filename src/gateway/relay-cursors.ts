/**
 * why: ADR 0109 §4: the newest event a gateway relayed from each worker, which is where its
 * catch-up of that worker's missed events starts when the uplink opens again.
 */
import type { EventHistoryHandle } from "../history/index.js";
import type { Logger } from "../ports/logging/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { SqliteDatabase, SqliteSchemaOwner } from "../ports/storage/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { isGatewayOwnEventName } from "./worker-link.js";

export interface RelayCursor {
  readonly id: string;
  readonly timestamp: number;
}

export interface RelayCursors {
  /** why: never rejects: a failed read answers `undefined`, and the worker is then relayed live only. */
  read(workerId: string): Promise<RelayCursor | undefined>;
  /** why: never throws: the event is already republished, and the next one writes again. */
  record(workerId: string, cursor: RelayCursor): void;
}

export function memoryRelayCursors(
  initial: Readonly<Record<string, RelayCursor>> = {},
): RelayCursors {
  const cursors = new Map<string, RelayCursor>(Object.entries(initial));
  return {
    read: async (workerId) => cursors.get(workerId),
    record: (workerId, cursor) => {
      cursors.set(workerId, cursor);
    },
  };
}

/** why: ADR 0036: the cursor table has its own owner and version, so an older gateway ignores it. */
export const relayCursorsOwner: SqliteSchemaOwner = {
  migrations: [
    "CREATE TABLE relay_cursors (worker_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, timestamp INTEGER NOT NULL) STRICT;",
  ],
  name: "relay-cursors",
  version: 1,
};

export interface StateRelayCursorsOptions {
  readonly database: SqliteDatabase;
  /** why: the row is written only while the history is, so a cursor never moves past what a rebuilt history lacks. */
  readonly historyWriting: () => boolean;
  /** why: ADR 0109 §4: the newest relayed event of a worker the gateway's history holds, where no row exists. */
  readonly fallback?: (workerId: string) => Promise<RelayCursor | undefined>;
  readonly logger?: Logger;
}

export function stateRelayCursors(options: StateRelayCursorsOptions): RelayCursors {
  const logger = options.logger ?? new NoopLogger();
  const thisRun = new Map<string, RelayCursor>();
  const fail = (what: string, error: unknown) =>
    logger.error(`Could not ${what} a worker's relay cursor`, { message: errorMessage(error) });
  return {
    read: async (workerId) => {
      const recorded = thisRun.get(workerId);
      if (recorded !== undefined) return recorded;
      try {
        const row = options.database
          .prepare("SELECT event_id, timestamp FROM relay_cursors WHERE worker_id = ?")
          .get(workerId);
        if (row !== undefined)
          return { id: String(row["event_id"]), timestamp: Number(row["timestamp"]) };
      } catch (error: unknown) {
        fail("read", error);
      }
      try {
        return await options.fallback?.(workerId);
      } catch (error: unknown) {
        fail("find from the history", error);
        return undefined;
      }
    },
    record: (workerId, cursor) => {
      thisRun.set(workerId, cursor);
      if (!options.historyWriting()) return;
      try {
        options.database
          .prepare(
            "INSERT OR REPLACE INTO relay_cursors (worker_id, event_id, timestamp) VALUES (?, ?, ?)",
          )
          .run(workerId, cursor.id, cursor.timestamp);
      } catch (error: unknown) {
        fail("record", error);
      }
    },
  };
}

const FALLBACK_PAGE = 100;

/** why: ADR 0109 §4: a bound on how far back the fallback looks for a relayed event, so a worker the gateway only logged lifecycle facts for costs a few reads. */
const FALLBACK_MAX_PAGES = 10;

/** why: with no stored row the newest event the history holds from the worker, skipping the names only a gateway emits, is the cursor; a history that is not writing says nothing, as its pages would be the ring's. */
export function historyRelayCursor(
  history: Pick<EventHistoryHandle, "opened" | "status" | "replayPage">,
): (workerId: string) => Promise<RelayCursor | undefined> {
  return async (workerId) => {
    await history.opened();
    if (!history.status().writing) return undefined;
    let beforeId: string | undefined;
    for (let pages = 0; pages < FALLBACK_MAX_PAGES; pages += 1) {
      const page = await history.replayPage({
        limit: FALLBACK_PAGE,
        workerId,
        ...(beforeId === undefined ? {} : { beforeId }),
      });
      if (page.kind !== "events") return undefined;
      const relayed = page.events.findLast((event) => !isGatewayOwnEventName(event.event));
      if (relayed !== undefined) return { id: relayed.id, timestamp: relayed.timestamp };
      const oldest = page.events[0];
      if (oldest === undefined || page.events.length < FALLBACK_PAGE) return undefined;
      beforeId = oldest.id;
    }
    return undefined;
  };
}
