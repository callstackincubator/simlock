import type { Clock } from "../ports/clock/index.js";
import type { PublishedListReader } from "../ports/http/index.js";
import type { Logger } from "../ports/logging/index.js";
import { errorMessage } from "../shared/error-message/index.js";

const GIBIBYTE = 1024 ** 3;
const KEPT_MS = 24 * 60 * 60_000;
export const LIST_READ_TIMEOUT_MS = 10_000;
const LIST_MAX_BYTES = 5 * 1024 * 1024;
/** why: a vendor's list is a claim: whatever it holds, the versions Simlock offers from it stay a list a person can read. */
export const MAX_OFFERED = 100;

export interface PublishedListOptions<Rows> {
  readonly clock: Clock;
  readonly parse: (body: Uint8Array, signal: AbortSignal) => Promise<Rows>;
  readonly reader: PublishedListReader;
  readonly url: string;
}

/**
 * why: ADR 0148: one vendor's list, read only when somebody asks. The rows are kept in memory for 24
 * hours, then asked for again and sent only if they changed. A failed read, or one `parse` refuses,
 * rejects and keeps nothing.
 */
export class PublishedList<Rows> {
  #kept: { readonly rows: Rows; readonly etag: string | undefined; readAt: number } | undefined;

  constructor(private readonly options: PublishedListOptions<Rows>) {}

  async rows(signal: AbortSignal): Promise<Rows> {
    const { clock, parse, reader, url } = this.options;
    const kept = this.#kept;
    if (kept !== undefined) {
      const age = clock.now() - kept.readAt;
      if (age >= 0 && age < KEPT_MS) return kept.rows;
    }
    const answer = await reader.read({
      etag: kept?.etag,
      maxBytes: LIST_MAX_BYTES,
      signal,
      timeoutMs: LIST_READ_TIMEOUT_MS,
      url,
    });
    if (answer.unchanged) {
      if (kept === undefined) throw new Error("The list is unchanged, but none is kept");
      kept.readAt = clock.now();
      return kept.rows;
    }
    const rows = await parse(answer.body, signal);
    this.#kept = { etag: answer.etag, readAt: clock.now(), rows };
    return rows;
  }
}

export interface ComponentBytes {
  readonly bytes: number;
  readonly estimated: boolean;
}

/**
 * why: ADR 0148 §2: the size `read` finds, or the estimate when it fails, finds none or has not ended
 * after 10 seconds, whatever `read` itself waits for. Never rejects, so an unreadable list can
 * neither stop an install nor leave it with no size to check.
 */
export async function bytesOrEstimate(options: {
  readonly clock: Clock;
  readonly component: string;
  readonly estimateBytes: number;
  readonly logger: Logger | undefined;
  readonly read: (signal: AbortSignal) => Promise<number | undefined>;
  readonly signal: AbortSignal;
}): Promise<ComponentBytes> {
  const { component, estimateBytes, logger } = options;
  try {
    const bytes = await withinReadTime(options);
    if (bytes !== undefined) return { bytes, estimated: false };
    logger?.info("The published list has no such component; its size is an estimate", {
      component,
    });
  } catch (error: unknown) {
    logger?.warn("The size of a component could not be read; it is an estimate", {
      component,
      reason: errorMessage(error),
    });
  }
  return { bytes: estimateBytes, estimated: true };
}

/** why: rejects 10 seconds after it was asked, or as `signal` ends it, whatever `read` itself waits for. */
export async function withinReadTime<Answer>(options: {
  readonly clock: Clock;
  readonly read: (signal: AbortSignal) => Promise<Answer>;
  readonly signal: AbortSignal;
}): Promise<Answer> {
  const { clock, read, signal } = options;
  const bounded = new AbortController();
  let end = (_reason: Error): void => undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    end = (reason) => {
      reject(reason);
      bounded.abort(reason);
    };
  });
  const onAbort = (): void => end(new Error("the install was ended"));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const timer = clock.setTimer(LIST_READ_TIMEOUT_MS, () => {
    end(new Error(`no answer after ${String(LIST_READ_TIMEOUT_MS)}ms`));
  });
  try {
    return await Promise.race([ended, read(bounded.signal)]);
  } finally {
    clock.cancel(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** why: a size in a list is a claim: outside what any simulator runtime or system image could be, it is not one. */
export function isPlausibleSize(bytes: unknown, minGibibytes: number): bytes is number {
  return (
    typeof bytes === "number" &&
    Number.isSafeInteger(bytes) &&
    bytes >= minGibibytes * GIBIBYTE &&
    bytes <= 50 * GIBIBYTE
  );
}
