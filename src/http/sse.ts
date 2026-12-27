import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

import type { Identity } from "../auth/index.js";
import { setTimerAt, type Clock, type TimerHandle } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { TokenConnections } from "./token-connections.js";

// why: ADR 0146 §5, both: a stream nobody reads would otherwise be held every later event. A reconnected worker brings at most 20,000 events at once, about 8 MB, so 32 MB holds four of them.
const MAX_WAITING_BYTES = 32 * 1024 * 1024;
const STUCK_MS = 60_000;

/** why: ~15s per the issue spec, so idle tunnels don't close the stream. */
const KEEPALIVE_MS = 15_000;

export interface SseEvent {
  readonly event: string;
  readonly data: unknown;
  readonly id?: string;
}

/**
 * why: One live feed. `subscribe` is called once per connection; it must invoke `send` for every
 * event to emit (in order) and `end` exactly once the stream should close after flushing
 * whatever `send` calls are already queued. The returned function unsubscribes.
 *
 * `send` returns a promise that resolves when *that* event has been written -- after the ones
 * queued before it, and after the client's stream has accepted the bytes. A source that
 * produces faster than the client reads awaits it and stops producing; one that cannot slow
 * down (a lease notice, a bus event) ignores it exactly as before.
 */
export interface SseSource {
  /** why: set for a source that pushes facts whatever its client does, so a client that stops reading is cut off (ADR 0146 §5); a command's output waits for its client instead. */
  readonly cutOffUnread?: true;
  subscribe(send: (event: SseEvent) => Promise<void>, end: () => void): () => void;
}

/**
 * why: Bridges an `SseSource` to a hono SSE response. Keepalive comments and the source's own
 * lifetime both go through the injected `Clock` -- no `stream.sleep` (real `setTimeout` under
 * the hood) and no bare timers. Client abort unsubscribes the source and cancels the timer.
 * The stream also ends when the token that opened it is revoked, and a `cutOffUnread` one when its
 * client stops reading.
 */
export function pipeSse(
  c: Context,
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly tokenConnections: TokenConnections;
  },
  source: SseSource,
  endsAt?: number,
): Response {
  const { clock, tokenConnections } = deps;
  const identity = c.get("identity") as Identity;
  let cutBody: () => void = () => undefined;
  const response = streamSSE(c, async (stream) => {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    // why: `resolveDone` is idempotent on its own (a second call is a no-op), so `finish` doesn't
    // need an `ended` guard -- and deliberately has none: a terminal event's `send` and its
    // `end()` call both happen synchronously in the same source callback (e.g. `lease_lost`),
    // so a guard flipped by `end()` before the queued write actually runs would silently drop
    // that last write. `stream.closed` (set by the runtime only once this callback returns and
    // `run()`'s `finally` closes it -- see hono's `streaming/sse.ts`) is the only signal writes
    // below check. It goes true only after `writeChain` has been awaited, except when the token is
    // revoked or the client cut off: that end awaits nothing, and drops the writes still queued.
    const finish = () => resolveDone();
    let dropped = false;
    let resolveDropped!: () => void;
    const droppedWrites = new Promise<void>((resolve) => {
      resolveDropped = resolve;
    });
    const drop = () => {
      dropped = true;
      resolveDropped();
      finish();
    };
    const unsettled = new Set<() => void>();

    // why: serializes writes: `send` can be invoked synchronously (an immediate current-state
    // event on subscribe) or later from an event-bus callback, and writes must land in order.
    // The promise for *this* event is handed back so a source that can slow down does; the
    // chain itself swallows the failure so an event nobody awaited cannot become an unhandled
    // rejection. The first write is `: open`: a proxy that holds response headers until the first body byte (Cloudflare Tunnel) shows nothing before it.
    let writeChain: Promise<void> = stream.write(": open\n\n").then(
      () => undefined,
      () => undefined,
    );
    const unread = new UnreadWatch(clock, (reason, waitingBytes) => {
      deps.logger.child("http").warn("Closed an event stream its client does not read", {
        path: c.req.path,
        reason,
        requesterId: identity.principal,
        waitingBytes,
      });
      drop();
      cutBody();
    });
    if (source.cutOffUnread === true) unread.add(0, writeChain);
    const send = (event: SseEvent): Promise<void> => {
      if (stream.closed || dropped) return Promise.resolve();
      const data = JSON.stringify(event.data);
      const written = writeChain.then(async () => {
        if (stream.closed || dropped) return;
        await stream.writeSSE({
          data,
          event: event.event,
          ...(event.id === undefined ? {} : { id: event.id }),
        });
      });
      // why: a revoke settles a write its client never reads, as a client that leaves does, so the source is not held at it.
      const settled = new Promise<void>((resolve, reject) => {
        unsettled.add(resolve);
        written.then(resolve, reject).finally(() => unsettled.delete(resolve));
      });
      writeChain = written.catch(() => undefined);
      if (source.cutOffUnread === true) {
        unread.add(Buffer.byteLength(data) + SSE_FRAME_BYTES + event.event.length, writeChain);
      }
      settled.catch(() => undefined);
      return settled;
    };

    let keepaliveTimer = clock.setTimer(KEEPALIVE_MS, tickKeepalive);
    function tickKeepalive(): void {
      if (stream.closed) return;
      writeChain = writeChain.then(async () => {
        if (stream.closed || dropped) return;
        await stream.write(": keepalive\n\n");
      });
      if (source.cutOffUnread === true) unread.add(0, writeChain);
      keepaliveTimer = clock.setTimer(KEEPALIVE_MS, tickKeepalive);
    }

    stream.onAbort(() => finish());

    const cancelEnd = endsAt === undefined ? undefined : setTimerAt(clock, endsAt, finish);

    const untrack = tokenConnections.track(identity, drop);

    const unsubscribe = source.subscribe(send, finish);
    await done;
    clock.cancel(keepaliveTimer);
    cancelEnd?.();
    unsubscribe();
    // why: a client that stopped reading never lets the queued writes finish, so the unread watch and a revoke can still end this wait.
    if (!dropped) await Promise.race([writeChain, droppedWrites]);
    unread.stop();
    untrack();
    for (const release of unsettled) release();
  });
  if (source.cutOffUnread !== true) return response;
  const { body, cut } = cuttable(response.body);
  cutBody = cut;
  return new Response(body, response);
}

/** why: marks a body that failed because its client did not read it, so the server closes that socket at once: nothing written to it would arrive. */
export class UnreadStreamError extends Error {
  constructor() {
    super("The client stopped reading the event stream");
    this.name = "UnreadStreamError";
  }
}

// why: hono's own close waits for the client to take what is queued, which one that stopped reading never does; an error on the body ends it at once and lets go of the queue.
function cuttable(source: ReadableStream<Uint8Array> | null): {
  readonly body: ReadableStream<Uint8Array>;
  readonly cut: () => void;
} {
  if (source === null) throw new Error("an event stream has no body");
  const reader = source.getReader();
  let cut!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      cut = () => {
        const error = new UnreadStreamError();
        controller.error(error);
        reader.cancel(error).catch(() => undefined);
      };
    },
    pull: async (controller) => {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { body, cut };
}

// why: what a message carries beside its name and data: "event: ", "data: " and three line ends.
const SSE_FRAME_BYTES = 16;

/** why: counts the bytes no client has taken yet, and calls `onUnread` once when they pass the limit or when none of them has moved for `STUCK_MS`. */
class UnreadWatch {
  #bytes = 0;
  #writes = 0;
  #movedAt = 0;
  #timer: TimerHandle | undefined;
  #stopped = false;

  constructor(
    private readonly clock: Clock,
    private readonly onUnread: (reason: "stuck" | "too-much", waitingBytes: number) => void,
  ) {}

  add(bytes: number, written: Promise<void>): void {
    if (this.#stopped) return;
    if (this.#writes === 0) this.#movedAt = this.clock.now();
    this.#writes += 1;
    this.#bytes += bytes;
    void written.then(() => {
      this.#writes -= 1;
      this.#bytes -= bytes;
      this.#movedAt = this.clock.now();
    });
    if (this.#bytes > MAX_WAITING_BYTES) this.#give("too-much");
    else this.#timer ??= this.clock.setTimer(STUCK_MS, () => this.#look());
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.clock.cancel(this.#timer);
    this.#timer = undefined;
  }

  #look(): void {
    this.#timer = undefined;
    if (this.#stopped || this.#writes === 0) return;
    const left = this.#movedAt + STUCK_MS - this.clock.now();
    if (left <= 0) this.#give("stuck");
    else this.#timer = this.clock.setTimer(left, () => this.#look());
  }

  #give(reason: "stuck" | "too-much"): void {
    this.stop();
    this.onUnread(reason, this.#bytes);
  }
}
