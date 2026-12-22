import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

import type { Identity } from "../auth/index.js";
import { setTimerAt, type Clock } from "../ports/clock/index.js";
import type { TokenConnections } from "./token-connections.js";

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
  subscribe(send: (event: SseEvent) => Promise<void>, end: () => void): () => void;
}

/**
 * why: Bridges an `SseSource` to a hono SSE response. Keepalive comments and the source's own
 * lifetime both go through the injected `Clock` -- no `stream.sleep` (real `setTimeout` under
 * the hood) and no bare timers. Client abort unsubscribes the source and cancels the timer.
 * The stream also ends when the token that opened it is revoked.
 */
export function pipeSse(
  c: Context,
  deps: { readonly clock: Clock; readonly tokenConnections: TokenConnections },
  source: SseSource,
  endsAt?: number,
): Response {
  const { clock, tokenConnections } = deps;
  const identity = c.get("identity") as Identity;
  return streamSSE(c, async (stream) => {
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
    // revoked: that end awaits nothing, and drops the writes still queued.
    const finish = () => resolveDone();
    let revoked = false;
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
    const send = (event: SseEvent): Promise<void> => {
      if (stream.closed || revoked) return Promise.resolve();
      const written = writeChain.then(async () => {
        if (stream.closed) return;
        await stream.writeSSE({
          data: JSON.stringify(event.data),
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
      settled.catch(() => undefined);
      return settled;
    };

    let keepaliveTimer = clock.setTimer(KEEPALIVE_MS, tickKeepalive);
    function tickKeepalive(): void {
      if (stream.closed) return;
      writeChain = writeChain.then(async () => {
        if (stream.closed) return;
        await stream.write(": keepalive\n\n");
      });
      keepaliveTimer = clock.setTimer(KEEPALIVE_MS, tickKeepalive);
    }

    stream.onAbort(() => finish());

    const cancelEnd = endsAt === undefined ? undefined : setTimerAt(clock, endsAt, finish);

    const untrack = tokenConnections.track(identity, () => {
      revoked = true;
      finish();
    });

    const unsubscribe = source.subscribe(send, finish);
    await done;
    clock.cancel(keepaliveTimer);
    cancelEnd?.();
    untrack();
    // why: a client that stopped reading never lets the queued writes finish, and a revoked token is owed none of them.
    if (!revoked) await writeChain;
    unsubscribe();
    for (const release of unsettled) release();
  });
}
