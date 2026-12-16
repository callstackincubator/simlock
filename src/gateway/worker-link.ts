/**
 * why: One worker's uplink, from the gateway's side (ADR 0005 §5, §7, §22, §31).
 *
 * Over the uplink the gateway is the protocol *client*: this class drives the worker's own
 * dispatcher with the same typed admin client a supervisor process uses over a unix socket
 * (`connectSimlockAdmin`), which is the whole reason the fleet needs no second API. What it
 * does with that client is exactly what §7 prescribes -- `status.get`, `list.get`,
 * `catalog.get` and `events.subscribe` on connect, a refresh on every worker event that can
 * change capacity, leases or installs (ADR 0010 §7), and a periodic refresh as a backstop -- plus §22's republishing of
 * those events onto the gateway's own bus with `workerId` added.
 *
 * One call §7 does not name is here too: `config.get`, for the worker's `downloads.policy`,
 * `downloads.timeoutMs` and `lease.maxTtlMs`, read with the catalog: on connect, on every
 * periodic refresh, and after `component.installed`. The policy is shown on the view for display
 * only: routing counts installed runtimes and never reads it (ADR 0009 §3). The uplink session is
 * admin, so the gateway may read it.
 */
import type { EventBus, EventName } from "../bus/index.js";
import { grantedDeviceSchema } from "../contract/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { LAST_RELEASE, PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import {
  WORKER_VIEW_BASELINE_EVENTS,
  WORKER_VIEW_CATALOG_EVENTS,
  WORKER_VIEW_UPDATE_EVENTS,
  workerViewFields,
} from "../contract/worker-view/index.js";
import type { StatusGetOutput } from "../admin/index.js";
import type { LinkConnection } from "../link/index.js";
import type { AcceptedUplink } from "../ports/link/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { workerProtocolRange } from "./protocol-window.js";
import type { RelayCursor, RelayCursors } from "./relay-cursors.js";
import type { GatewayWorkerClient } from "./worker-client.js";
import type { GatewayUplinkSession } from "./uplink-session.js";
import type { WorkerGrantedDevice, WorkerRegistry } from "./worker-registry.js";
import { errorMessage } from "../shared/error-message/index.js";

/**
 * why: How long the gateway waits for one round trip to a worker before giving up on it.
 * `SimlockWire` keeps no per-call timeout of its own (ADR 0003 leaves that to the caller), so a
 * call on a half-open socket the OS has not yet reported dead can otherwise hang forever. Two
 * findings from #117's first review round share this one root cause: a hung `events.unsubscribe`
 * stalls `close()` behind an RPC that will never answer, which is what widens a stale link's
 * window from microseconds to minutes before its `onClose` ever fires (the D1 reconnect bug);
 * and a hung refresh round trip latches `#refreshing` forever, freezing a view that still claims
 * to be `connected`. Ten seconds is far above any real round trip and far below the kind of gap
 * that turns "briefly stale" into "silently wrong".
 */
export const WORKER_CALL_TIMEOUT_MS = 10_000;

/**
 * why: P1/C-1: how many consecutive *transport-liveness* failures are allowed before the gateway
 * gives up on this link and closes it -- specifically, `status.get` itself timing out, not the
 * batch of calls behind it. `runDispatch` (`dispatch.ts`) parks every operation except
 * `status.get` behind the worker's startup-readiness gate, so on a worker mid-`converge` (a
 * per-device shell-out plus capacity shutdowns, routinely tens of seconds) `list.get`,
 * `catalog.get`, `config.get` and `events.subscribe` can all be genuinely, harmlessly slow while
 * the transport itself is fine. `#rebuildView` awaits `status.get` on its own, ahead of the rest
 * of the refresh, and resets `#consecutiveRefreshTimeouts` to zero the instant it answers -- so a
 * worker that is merely busy converging never counts against this limit at all, no matter how
 * long its startup gate stays shut. Only `status.get` itself failing to answer counts.
 *
 * One is not enough -- D3's single hung `status.get` recovering on its very next attempt is a
 * real, common case (a worker briefly slow, not a half-open socket) and must not tear the link
 * down for it. But nothing was acting on a *repeated* timeout either: a half-open uplink (NAT
 * rebind, a cable pull, a kernel panic -- no FIN) has every `status.get` time out forever while
 * `connection` keeps reporting `connected` with a `lastSeenAt` that never moves again. Two in a
 * row means two consecutive refresh attempts each got no answer to `status.get` at all -- and
 * since a refresh is triggered either by a worker event (immediately) or by the periodic tick
 * backstop (`refreshIntervalMs`, 30s by default), the wall-clock gap between those two failures
 * can be anywhere from milliseconds (events firing on an already-dead link) up to roughly two
 * tick intervals, not a fixed "one minute" -- that figure assumed a single bundled timeout per
 * tick, which is exactly the bundling this fix removes.
 */
export const MAX_CONSECUTIVE_REFRESH_TIMEOUTS = 2;

class WorkerCallTimeoutError extends Error {
  constructor(what: string) {
    super(`Timed out waiting for the worker's ${what}`);
    this.name = "WorkerCallTimeoutError";
  }
}

/** why: How the gateway turns an accepted uplink into a driven session. Injected so a test can
 * script a worker without a `DaemonServer` behind it. */
export type WorkerClientFactory = (
  connection: LinkConnection,
  principal: string,
) => Promise<GatewayWorkerClient>;

export interface WorkerLinkOptions {
  readonly uplink: Omit<AcceptedUplink, "connection"> & { readonly connection: LinkConnection };
  readonly registry: WorkerRegistry;
  readonly eventBus: EventBus;
  readonly clock: Clock;
  readonly principal: string;
  readonly logger?: Logger;
  readonly connect: WorkerClientFactory;
  readonly onClosed?: (workerId: string) => void;
  readonly relayCursors?: RelayCursors;
  /**
   * why: Whether the owning `GatewayService` still considers this link the current one for its
   * worker id. A worker's uplink is keyed by worker id, not by link, so a reconnect that
   * replaces this link with a newer one leaves this one to close on its own time -- a stale
   * TCP path can take minutes to be reported dead (D1). Without this guard that late close
   * would call `registry.disconnected` on a worker id a newer, live link now owns, and nothing
   * would ever correct it: `refresh()` never touches `connection`. Defaults to "yes" so a
   * caller that never replaces links (every test that does not exercise a reconnect) need not
   * supply one.
   */
  readonly isCurrentLink?: () => boolean;
}

/** why: The `list.get` answer narrowed to the grant shape rather than the view's device shape, which keeps `driverDeviceId`
 * for the lease payload a gateway serves its holder (`GET /v1/leases/{id}`). Kept off the view,
 * in the registry beside it: see `WorkerGrantedDevice`. `list.get`'s contract also admits a
 * device without `driverDeviceId`, so one that does not parse is left out on its own rather than
 * failing the view's refresh; its lease then answers `UNKNOWN_LEASE` rather than a made-up udid. */
function grantedDevices(devices: readonly unknown[]): WorkerGrantedDevice[] {
  return devices.flatMap((device) => {
    const parsed = grantedDeviceSchema.safeParse(device);
    return parsed.success ? [parsed.data] : [];
  });
}

export class WorkerLink {
  readonly workerId: string;
  readonly #logger: Logger;
  #client: GatewayWorkerClient | undefined;
  #unsubscribeEvents: (() => Promise<void>) | undefined;
  #closed = false;
  /** why: ADR 0109 §3: live pushes since the subscribe was sent, until the catch-up ends; `undefined` once it has. */
  #held: RelayedEnvelope[] | undefined;
  /** why: ADR 0109 §3: set when the held pushes passed `HELD_PUSH_LIMIT` and the hold ended early, so the catch-up in flight republishes nothing more. */
  #holdOverflowed = false;
  /** why: ADR 0109 §3: the ids the catch-up has republished so far, so held pushes released by an overflow between two batches skip them. */
  #republished = new Set<string>();
  #refreshing = false;
  #queuedRefresh: QueuedRefresh | undefined;
  /** why: P1/C-1: consecutive `status.get` timeouts, reset to 0 the instant any `status.get` answers
   * (inside `#rebuildView`) rather than only once a whole refresh completes -- see
   * `MAX_CONSECUTIVE_REFRESH_TIMEOUTS`'s comment for why liveness is judged on that one call. */
  #consecutiveRefreshTimeouts = 0;
  // why: an incompatible worker is asked only the frozen `daemon.update` (ADR 0005 §31, ADR 0042 §1), so its refresh is that query.
  #incompatible = false;
  /** why: ADR 0122 §1: the answer the worker last confirmed on this connection; a call that failed or was given up clears it, since the worker may still handle it late. */
  #toldDrained: boolean | undefined;
  /** why: ADR 0122 §1: a worker that refused the call is not asked again on this connection. */
  #drainRefused = false;
  #telling: Promise<void> | undefined;

  constructor(private readonly options: WorkerLinkOptions) {
    this.workerId = options.uplink.workerId;
    this.#logger = options.logger ?? new NoopLogger();
  }

  /** why: `./fleet-ports.ts`'s `WorkerDispatchTarget#reachable` -- false once this link is closing or
   * closed (`close()`/`#handleClosed` both set `#closed` before anything else). Read by #118's
   * `FleetLeaseCoordinator` through that interface, which is a structural access `fallow`'s
   * audit cannot follow -- hence the ignore below. */
  // fallow-ignore-next-line unused-class-member -- reached only through the `WorkerDispatchTarget` interface (FleetLeaseCoordinator); the audit cannot follow a member access through that.
  get reachable(): boolean {
    return !this.#closed;
  }

  get tokenId(): string | undefined {
    return this.options.uplink.tokenId;
  }

  // fallow-ignore-next-line unused-class-member -- reached only through the `WorkerDispatchTarget` interface (FleetLeaseCoordinator); the audit cannot follow a member access through that.
  client(): GatewayWorkerClient | undefined {
    return this.#closed ? undefined : this.#client;
  }

  /**
   * why: Completes the handshake and builds the first view. Never throws: a worker that cannot be
   * driven is a fact about the fleet, reported in its view and its log line, not an error the
   * gateway's accept path has to survive.
   */
  async start(): Promise<void> {
    this.options.uplink.connection.onClose(() => this.#handleClosed());
    const connect = this.options.connect;
    let client: GatewayWorkerClient;
    try {
      // why: C3: bounded like every other call this class makes (see `WORKER_CALL_TIMEOUT_MS`) --
      // `hello` is a round trip too, and a peer that completes the WebSocket upgrade with a
      // valid join token and then never answers it would otherwise hang `start()` forever,
      // holding an open socket and a slot in `#links` with no view to show for it (D2's failure
      // mode, one call earlier in this same method).
      client = await this.#withTimeout(
        connect(this.options.uplink.connection, this.options.principal),
        "hello",
      );
    } catch (error: unknown) {
      // why: A `hello` that failed for any reason other than version negotiation (see below): there
      // is no session to drive, so there is nothing to put in a view either.
      this.#logger.warn("Worker uplink handshake failed", {
        workerId: this.workerId,
        message: errorMessage(error),
      });
      await this.close();
      return;
    }
    this.#client = client;

    // why: ADR 0003 §6's degraded client is how a version mismatch surfaces: `connectSimlockAdmin`
    // keeps the connection open and every call rejects with the captured
    // `PROTOCOL_VERSION_UNSUPPORTED`, carrying both ranges. One call is therefore the probe
    // *and* the first `status.get` -- so a compatible worker pays nothing for the check.
    try {
      // why: The result is deliberately discarded: this call exists to *fail* on a mismatched
      // protocol, and the view is built by the full refresh below rather than from half a
      // snapshot taken before the event subscription exists. Bounded like every other call this
      // class makes (see `WORKER_CALL_TIMEOUT_MS`): a worker that never answers `status.get` at
      // all must not hang the handshake forever.
      await this.#withTimeout(client.getStatus(), "status.get");
    } catch (error: unknown) {
      if (isSimlockError(error) && error.code === "PROTOCOL_VERSION_UNSUPPORTED") {
        this.#incompatible = true;
        // why: ADR 0005 §31: marked `incompatible`, with both ranges, and never asked anything else.
        // The uplink stays open on purpose -- the worker is running and will reconnect on its
        // own schedule after an upgrade; closing it here would just make it redial.
        this.options.registry.incompatible(
          this.workerId,
          this.options.uplink.label,
          { gateway: error.details.client, worker: error.details.daemon },
          error.details.daemonVersion,
        );
        this.#logger.warn("Worker speaks no protocol version this gateway supports", {
          workerId: this.workerId,
          worker: error.details.daemon,
          gateway: error.details.client,
        });
        return;
      }
      this.#logger.warn("Worker uplink failed its first status call", {
        workerId: this.workerId,
        message: errorMessage(error),
      });
      await this.close();
      return;
    }

    if (client.role !== "admin") {
      // why: ADR 0005 §5 says the worker grants this session `admin` because it dialled the gateway
      // named in its own config. A worker that did not is either older than #117 or
      // misconfigured; either way the gateway can read nothing useful from it, and pretending
      // otherwise would produce a view full of `FORBIDDEN`s.
      this.#logger.error("Worker did not grant the gateway an admin session; closing the uplink", {
        workerId: this.workerId,
        role: client.role,
      });
      await this.close();
      return;
    }

    this.options.registry.connected(this.workerId, this.options.uplink.label, client.daemonVersion);
    // why: Subscribed before the first full refresh, not after: an event that fires while the
    // refresh is in flight then queues another one, instead of falling in a gap between the
    // two calls. It costs one extra `status.get` per connect, which is the cheapest call the
    // worker has.
    this.#held = [];
    this.#holdOverflowed = false;
    const subscription = client.subscribeEvents((push) => {
      if (this.#held === undefined) this.#onWorkerEvent(push.event);
      else if (this.#held.length < HELD_PUSH_LIMIT) this.#held.push(push.event);
      else {
        // why: ADR 0109 §3: a worker that keeps pushing and never answers must not grow this list without bound; past the limit the hold ends and every push goes out in arrival order.
        this.#holdOverflowed = true;
        this.#releaseHeld();
        if (!this.#superseded()) this.#onWorkerEvent(push.event);
      }
    });
    let subscribed = false;
    try {
      this.#unsubscribeEvents = await this.#withTimeout(subscription, "events.subscribe");
      subscribed = true;
    } catch (error: unknown) {
      // why: H4: a `WorkerCallTimeoutError` here is not a refusal -- the worker was never asked and
      // said no, its answer just did not arrive within `WORKER_CALL_TIMEOUT_MS`. Logging it as
      // "refused" asserts something this code cannot know: the RPC may yet land, or may already
      // have subscribed the worker on its end with no unsubscribe handle this link ever
      // receives -- there is no way to unsubscribe that short of closing the whole link.
      // Distinguishing the two in the log is this method's job even though neither path retries
      // the subscription itself; a refused one is covered by the tick, a late one by below.
      if (error instanceof WorkerCallTimeoutError) {
        // why: #414: a worker still `starting` parks `events.subscribe` until its startup ends, and
        // sends `daemon.started` before that parked call subscribes, so nothing else tells this
        // link the worker is ready. The late answer is that signal: keep the handle it carries
        // and read the worker in full, instead of leaving the `starting` view until a lease,
        // device or install event or the tick. `refresh` drops itself on a closed or replaced
        // link, so the late answer needs no guard of its own.
        void subscription.then(
          (unsubscribe) => {
            this.#unsubscribeEvents = unsubscribe;
            void this.#catchUpAndRelease(client).then(() => this.refresh());
          },
          () => undefined,
        );
        this.#logger.warn(
          "Worker did not answer an event subscription in time; reading it again when it answers",
          { workerId: this.workerId },
        );
      } else {
        this.#logger.warn("Worker refused an event subscription; falling back to the tick", {
          workerId: this.workerId,
          message: errorMessage(error),
        });
        this.#releaseHeld();
      }
    }
    if (subscribed) await this.#catchUpAndRelease(client);
    await this.refresh({ includeCatalog: true });
  }

  /** why: ADR 0109 §3: the pushes held since the subscribe go out after the catch-up, so a newer fact never lands before an older one. */
  async #catchUpAndRelease(client: GatewayWorkerClient): Promise<void> {
    this.options.registry.setCatchingUp(this.workerId, true);
    this.#republished = new Set();
    try {
      await this.#catchUp(client);
      this.#releaseHeld();
    } finally {
      // why: a link a reconnect replaced must not end the catch-up of the link that replaced it.
      if (!this.#superseded()) this.options.registry.setCatchingUp(this.workerId, false);
    }
  }

  #releaseHeld(): void {
    const caughtUp = this.#republished;
    const held = this.#held ?? [];
    this.#held = undefined;
    if (this.#superseded()) return;
    for (const envelope of held) {
      if (!caughtUp.has(envelope.id)) this.#onWorkerEvent(envelope);
    }
  }

  /**
   * why: ADR 0109 §1: the events the worker emitted while this gateway was not listening are fetched
   * from the worker's own history, back to the newest one this gateway relayed from it, and
   * republished oldest first through the same relay as a live event.
   */
  async #catchUp(client: GatewayWorkerClient): Promise<void> {
    const cursor = await this.options.relayCursors?.read(this.workerId);
    if (cursor === undefined) return;
    const { caughtUp, gap } = await this.#pageBack(client, cursor);
    if (this.#superseded()) return;
    if (this.#holdOverflowed) return this.#stopForOverflow();
    for (let from = 0; from < caughtUp.length; from += CATCH_UP_BATCH) {
      // why: ADR 0109 §7: a batch at a time, so a long catch-up does not stop the gateway; a link a reconnect or `stop()` replaced republishes nothing more.
      if (from > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.#superseded()) return;
      if (this.#holdOverflowed) return this.#stopForOverflow();
      for (const envelope of caughtUp.slice(from, from + CATCH_UP_BATCH)) {
        this.#relay(envelope);
        this.#republished.add(envelope.id);
      }
    }
    this.#logCatchUp(caughtUp.length, gap);
  }

  /** why: a catch-up ends without paging or republishing more once its link is gone or its hold ended early. */
  #catchUpStopped(): boolean {
    return this.#holdOverflowed || this.#superseded();
  }

  /** why: the hold ended early, so the pushes already went out; the catch-up stops where it is and says it left a gap. */
  #stopForOverflow(): void {
    this.#logCatchUp(this.#republished.size, {
      reason: "failed",
      failure: new Error(HELD_PUSH_LIMIT_MESSAGE),
    });
  }

  /** why: pages the worker's history newest first until a page holds the cursor, and answers what came after it, oldest first, with why it stopped early when it did. */
  async #pageBack(
    client: GatewayWorkerClient,
    cursor: RelayCursor,
  ): Promise<{ readonly caughtUp: RelayedEnvelope[]; readonly gap?: CatchUpGap }> {
    const missed: RelayedEnvelope[][] = [];
    let beforeId: string | undefined;
    for (let calls = 0; ; calls += 1) {
      if (this.#catchUpStopped()) return { caughtUp: [] };
      if (calls === CATCH_UP_MAX_PAGES)
        return { caughtUp: missed.flat(), gap: { reason: "page-cap" } };
      let page: readonly RelayedEnvelope[];
      try {
        page = await this.#withTimeout(
          client.replayEvents({
            limit: CATCH_UP_PAGE_LIMIT,
            ...(beforeId === undefined ? {} : { beforeId }),
          }),
          "events.replay",
        );
      } catch (error: unknown) {
        return { caughtUp: missed.flat(), gap: { reason: "failed", failure: error } };
      }
      const { after, reached } = splitAtCursor(page, cursor);
      missed.unshift(after);
      if (reached) return { caughtUp: missed.flat() };
      const oldest = page[0];
      if (oldest === undefined || page.length < CATCH_UP_PAGE_LIMIT)
        return { caughtUp: missed.flat(), gap: { reason: "history-start" } };
      beforeId = oldest.id;
    }
  }

  #logCatchUp(count: number, gap: CatchUpGap | undefined): void {
    if (gap === undefined) {
      if (count > 0)
        this.#logger.info("Caught up events a worker emitted while away", {
          workerId: this.workerId,
          count,
        });
      return;
    }
    this.#logger.warn(
      "Could not catch up every event a worker emitted while away; earlier ones are lost",
      {
        workerId: this.workerId,
        reason: gap.reason,
        caughtUp: count,
        ...(gap.failure === undefined ? {} : { message: errorMessage(gap.failure) }),
      },
    );
  }

  /**
   * why: Rebuilds this worker's view. Concurrent calls coalesce into one in-flight refresh plus at
   * most one queued follow-up: a burst of worker events (a lease granted, its device leased,
   * its capacity changed) must not become a burst of round trips, but the *last* event in a
   * burst must still be reflected.
   *
   * Resolves once a refresh that started after this call has finished, so a caller that awaits
   * it reads a view at least as new as the moment it asked: a call that coalesces into the
   * queued follow-up waits for that follow-up, not for the one already in flight. Never rejects.
   */
  async refresh(options: RefreshOptions = {}): Promise<void> {
    const client = this.#client;
    if (client === undefined || this.#closed) return;
    if (this.#incompatible) return this.#queryUpdate(client);
    if (this.#refreshing) {
      this.#queuedRefresh = queueRefresh(this.#queuedRefresh, options);
      return this.#queuedRefresh.done;
    }
    this.#refreshing = true;
    try {
      // why: No reset here on success: `#rebuildView` already reset `#consecutiveRefreshTimeouts` to
      // 0 the moment its `status.get` answered (C-1), which is a strictly earlier point than
      // this `await` ever returning -- reaching here without throwing is only possible once
      // that has already happened, which is what makes a second reset here dead code rather
      // than defense in depth.
      await this.#rebuildView(client, options.includeCatalog === true);
    } catch (error: unknown) {
      // why: A refresh that fails because the uplink died needs no handling here: `onClose` has
      // already marked the view disconnected. Anything else is worth a line, and the next tick
      // will try again.
      this.#logger.debug("Worker view refresh failed", {
        workerId: this.workerId,
        message: errorMessage(error),
      });
      this.#countTimeout(error);
    } finally {
      this.#refreshing = false;
      const queued = this.#queuedRefresh;
      this.#queuedRefresh = undefined;
      if (queued !== undefined) {
        if (this.#closed) queued.resolve();
        else void this.refresh(queued.options).then(queued.resolve);
      }
    }
  }

  /**
   * why: ADR 0122 §3: tells the worker the registry's current drain answer unless it confirmed that
   * one on this connection. One call at a time; an answer that changes during a call is sent after
   * it. Never rejects: it ends when the worker was told, refused or failed the call, or the
   * connection closed.
   */
  tellDrained(): Promise<void> {
    this.#telling ??= this.#tellUntilCurrent().finally(() => {
      this.#telling = undefined;
    });
    return this.#telling;
  }

  async #tellUntilCurrent(): Promise<void> {
    for (;;) {
      const drained = this.#answerToTell();
      if (drained === undefined || !(await this.#tell(drained))) return;
    }
  }

  /** why: the registry's current answer when the worker still has to be told it, and `undefined` when it was, refused, or cannot be reached. */
  #answerToTell(): boolean | undefined {
    const view = this.options.registry.view(this.workerId);
    if (this.#client === undefined || this.#superseded() || this.#drainRefused) return undefined;
    if (view?.connection !== "connected" || view.drained === this.#toldDrained) return undefined;
    return view.drained;
  }

  async #tell(drained: boolean): Promise<boolean> {
    const client = this.#client;
    if (client === undefined) return false;
    const input = { workerId: this.workerId };
    try {
      await this.#withTimeout<unknown>(
        drained ? client.drainWorker(input) : client.undrainWorker(input),
        drained ? "worker.drain" : "worker.undrain",
      );
      this.#toldDrained = drained;
      return true;
    } catch (error: unknown) {
      this.#toldDrained = undefined;
      this.#drainRefused = isSimlockError(error) && error.code === "UNSUPPORTED_IN_WORKER_MODE";
      return false;
    }
  }

  #countTimeout(error: unknown): void {
    // why: P1: a `WorkerCallTimeoutError` here is not "anything else" -- it is the one failure this
    // class already knows means "the socket is not answering", and it used to mean nothing
    // happened at all: `registry.refresh` was never reached, so `connection` stayed
    // `connected` and `lastSeenAt` stayed stale, forever, on a half-open uplink. After
    // `MAX_CONSECUTIVE_REFRESH_TIMEOUTS` in a row, close the link -- which routes through
    // `#handleClosed` into `registry.disconnected` -- rather than let it keep confidently
    // reporting a machine nothing can reach. `close()` is fire-and-forget here on purpose: it
    // flips `#closed` synchronously before its own first `await`, which is what the `finally`
    // block below needs to skip queuing another refresh behind a link that is on its way out.
    if (error instanceof WorkerCallTimeoutError) {
      this.#consecutiveRefreshTimeouts += 1;
      if (this.#consecutiveRefreshTimeouts >= MAX_CONSECUTIVE_REFRESH_TIMEOUTS) {
        this.#logger.warn("Worker stopped answering; closing its uplink", {
          workerId: this.workerId,
          consecutiveTimeouts: this.#consecutiveRefreshTimeouts,
        });
        void this.close();
      }
    }
  }

  // why: a failed query keeps the last view, so its error is dropped.
  async #queryUpdate(client: GatewayWorkerClient): Promise<void> {
    try {
      const answer = await this.#withTimeout(client.updateDaemon({ query: true }), "daemon.update");
      if (this.#superseded()) return;
      this.options.registry.refreshUpdate(this.workerId, answer);
    } catch (error: unknown) {
      this.#logger.debug("Incompatible worker's update query failed", {
        workerId: this.workerId,
        message: errorMessage(error),
      });
    }
  }

  /** why: The round trips one refresh makes, and what they become in the view. Split out of
   * `refresh` so that method is only the coalescing rule and this one is only the reads.
   * Bounded as one unit per call (D3): a worker that never answers one of these calls must not
   * latch `#refreshing` forever and freeze the view mid-flight while it still reports
   * `connected`. `status.get` is awaited on its own, ahead of the rest, and its arrival resets
   * `#consecutiveRefreshTimeouts` immediately (C-1): it is the one call `runDispatch` never
   * parks behind the worker's startup-readiness gate, so it answering is proof the transport is
   * alive even while the other three are genuinely, harmlessly queued behind a slow `converge`
   * -- application latency, not transport death, and P1's counter must not confuse the two. */
  async #rebuildView(client: GatewayWorkerClient, includeCatalog: boolean): Promise<void> {
    const status = await this.#withTimeout(client.getStatus(), "status.get");
    // why: taken the moment status answers, so a slow read beside it cannot make the load look fresher.
    const receivedAt = this.options.clock.now();
    this.#consecutiveRefreshTimeouts = 0;
    // why: a starting worker answers `status.get` with its health, host and load only, and the rest
    // is unchecked, so its view is built from those facts; the next refresh reads it in full.
    if (status.daemon.health === "starting") {
      this.#refreshStarting(client, status, receivedAt);
      return;
    }
    // why: A starting answer dropped the view's catalog, and a refresh that does not read one would
    // leave the worker without it (and so not taking requests) until the next periodic read.
    const catalogKnown = this.options.registry.view(this.workerId)?.catalog !== undefined;
    await this.#refreshRunning(client, status, receivedAt, includeCatalog || !catalogKnown);
  }

  async #refreshRunning(
    client: GatewayWorkerClient,
    status: StatusGetOutput,
    receivedAt: number,
    includeCatalog: boolean,
  ): Promise<void> {
    const [devices, catalog, config, baselines] = await this.#withTimeout(
      Promise.all([
        client.list({ kind: "devices" }),
        includeCatalog ? client.getCatalog() : undefined,
        // why: Read on the same pass as the catalog: neither changes with a lease or a device, so
        // the per-event refresh stays at the two calls that do.
        includeCatalog ? client.getConfig() : undefined,
        // why: a baseline changes with a save, a remove or a stale mark, not with a lease, so it is read with the catalog.
        includeCatalog ? client.listBaselines() : undefined,
      ]),
      "view refresh",
    );
    // why: H2: the same asymmetry D1 fixed in `#handleClosed`, one write later. This link's own
    // `close()`/`#handleClosed` may have run while the round trips above were in flight -- a
    // reconnect that replaced this link with a newer one, or an explicit `stop()` -- and without
    // this re-check the write below would land after the successor's own, more recent refresh,
    // overwriting a fresh view with a stale one for up to `WORKER_CALL_TIMEOUT_MS`.
    if (this.#superseded()) return;
    // why: The leases come from `status.get` and the devices from the `list.get` after it, and a
    // worker keeps a device while a lease holds it, so a lease reported here names a device in
    // `devices` unless it ended in between. One `refresh` call commits both, so a lease is
    // never visible before its device. The view's fields come from the contract's one view
    // builder (ADR 0012 §1), the same one a worker answers `worker.list` about itself with; it
    // narrows the device records, so no `driverData` crosses the fleet into a gateway client's
    // `status.get`.
    this.options.registry.refresh(this.workerId, {
      ...workerViewFields({
        devices,
        receivedAt,
        status,
        ...(catalog === undefined ? {} : { catalog }),
        ...(config === undefined ? {} : { config }),
        ...(baselines === undefined ? {} : { baselines }),
      }),
      grantedDevices: grantedDevices(devices),
      version: client.daemonVersion,
    });
  }

  /** why: Whether this link has been closed or replaced by a newer one for the same worker, so what
   * it read must not be written (H2). The one place that asks. */
  #superseded(): boolean {
    return this.#closed || (this.options.isCurrentLink?.() ?? true) === false;
  }

  /** why: a link a reconnect or `stop()` has replaced must not write, so a stale answer never
   * overwrites the view the current link owns. */
  #refreshStarting(client: GatewayWorkerClient, status: StatusGetOutput, receivedAt: number): void {
    if (this.#superseded()) return;
    this.options.registry.refresh(this.workerId, {
      ...workerViewFields({ receivedAt, status }),
      version: client.daemonVersion,
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const unsubscribe = this.#unsubscribeEvents;
    this.#unsubscribeEvents = undefined;
    // why: Best-effort throughout: the connection may already be gone, which is the common case
    // here. The client and the connection are both closed -- closing the client is what tears
    // down its own bookkeeping, and closing the connection is what guarantees the socket is
    // gone even if the client never opened one (or failed on its way out).
    //
    // `unsubscribe` is a real `events.unsubscribe` round trip (D2): on a half-open socket it can
    // otherwise hang forever, since `.catch(() => undefined)` only swallows a *rejection* and
    // never fires on a promise that just never settles -- which is exactly what widened D1's
    // reconnect window from microseconds to minutes. Bounding it here is what lets `close()`
    // always reach `connection.close()`.
    await this.#withTimeout(unsubscribe?.() ?? Promise.resolve(), "events.unsubscribe").catch(
      () => undefined,
    );
    await this.#client?.close().catch(() => undefined);
    await this.options.uplink.connection.close().catch(() => undefined);
  }

  #handleClosed(): void {
    this.#closed = true;
    // why: ADR 0005 §6: the uplink is keyed by worker id, not by this link, so a worker that
    // reconnects while this link's socket is still (half-)open replaces it in the gateway's
    // bookkeeping well before the old socket is ever reported dead (D1). Marking the registry
    // disconnected here regardless would flip the *live* successor's view -- permanently,
    // since `refresh()` never touches `connection` -- so a late close only counts when this is
    // still the link the service considers current for its worker id.
    if (this.options.isCurrentLink?.() ?? true) this.options.registry.disconnected(this.workerId);
    this.options.onClosed?.(this.workerId);
  }

  #withTimeout<Value>(promise: Promise<Value>, what: string): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      let settled = false;
      const timer = this.options.clock.setTimer(WORKER_CALL_TIMEOUT_MS, () => {
        if (settled) return;
        settled = true;
        reject(new WorkerCallTimeoutError(what));
      });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.options.clock.cancel(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          this.options.clock.cancel(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /**
   * why: a push names its own event with a plain string nothing proves the worker owns, while
   * `workerId` is merged in here and cannot be spoofed -- so the names only a gateway authors
   * (`GATEWAY_OWN_EVENTS`) are refused by name, or a worker would write `worker.removed` or
   * `request.granted` straight into the operator's audit trail. Any other name is forwarded
   * unchanged: a newer worker's vocabulary is a fact its consumers need, and a gateway that
   * dropped it would lose it from `events.replay`. The name, module and `id` travel as they
   * arrived -- the fact happened on that machine at that time, and rewriting either would
   * make the audit trail lie about where it happened; `workerId` is what says which machine. An
   * event whose payload nests deeper than `MAX_RELAYED_PAYLOAD_DEPTH`, or cannot be serialized,
   * is dropped with one logged error.
   */
  #onWorkerEvent(envelope: RelayedEnvelope): void {
    if (!this.#relay(envelope)) return;
    // why: ADR 0010 §7: an installed component is a new catalog entry, so that refresh re-reads it.
    if (changesCapacityOrLeases(envelope.event))
      void this.refresh({
        includeCatalog:
          (WORKER_VIEW_CATALOG_EVENTS as readonly string[]).includes(envelope.event) ||
          (WORKER_VIEW_BASELINE_EVENTS as readonly string[]).includes(envelope.event),
      });
  }

  /** why: whether the event crossed onto the bus; the one rule for a live push and a caught-up event alike. */
  #relay(envelope: RelayedEnvelope): boolean {
    if (GATEWAY_OWN_EVENTS.has(envelope.event)) {
      this.#logger.warn("Worker sent an event name reserved for the gateway itself; dropping it", {
        workerId: this.workerId,
        event: envelope.event,
      });
      return false;
    }
    const payload = isRecord(envelope.payload)
      ? { ...envelope.payload, workerId: this.workerId }
      : { workerId: this.workerId };
    // why: the one cast in this file: a worker's event name is a string on the wire (see
    // `eventEnvelopeSchema`), and a *newer* worker may legitimately send a name this gateway's
    // `EventMap` has never heard of. Forwarding it is better than dropping it -- the envelope
    // is what `events.replay` returns, and a consumer that knows the name gets it either way.
    // ADR 0014 §2: the worker's `id` and `timestamp` travel with the fact (the wire layer bounded
    // both); only `seq` is this bus's own.
    const stamped = {
      event: envelope.event as EventName,
      id: envelope.id,
      module: envelope.module,
      payload: payload as never,
      timestamp: envelope.timestamp,
    };
    // why: one event nobody can serialize (a payload nested too deep) would throw in the IPC push, `events.replay` and the history on every use while it stays in the ring, so it never enters the bus; the depth is measured without recursion because a stack-dependent check lets a payload just under the limit through.
    try {
      if (exceedsDepth(payload, MAX_RELAYED_PAYLOAD_DEPTH))
        throw new Error("payload nests too deep");
      JSON.stringify(stamped);
    } catch (error: unknown) {
      this.#logger.error("Worker sent an event that cannot be relayed; dropping it", {
        workerId: this.workerId,
        event: envelope.event,
        eventId: envelope.id,
        error: errorMessage(error),
      });
      return false;
    }
    this.options.eventBus.republish(stamped);
    this.options.relayCursors?.record(this.workerId, {
      id: envelope.id,
      timestamp: envelope.timestamp,
    });
    return true;
  }
}

/**
 * why: a worker's `events.subscribe` push carries an event name it simply claims, and the uplink
 * proves only that it holds a worker credential -- so the names whose facts a gateway is the sole
 * author of have to be dropped rather than forwarded, or a worker would put a dispatch or a grant
 * it never served into the operator's audit trail, beside the gateway's genuine ones.
 */
const GATEWAY_OWN_EVENTS: ReadonlySet<string> = new Set([
  "worker.connected",
  "worker.rejected",
  "worker.disconnected",
  "worker.removed",
  "worker.drain-started",
  "worker.drain-ended",
  "request.dispatched",
  "request.granted",
  "fleet.update-halted",
  "fleet.update-finished",
]);

/** why: the one list of names only a gateway emits, read by the cursor fallback and the alert rule too. */
export function isGatewayOwnEventName(name: string): boolean {
  return GATEWAY_OWN_EVENTS.has(name);
}

/**
 * why: Which worker events make a view stale (ADR 0005 §7: "every worker event that changes capacity
 * or leases"). Matched by subject prefix rather than an explicit list of names: every event
 * about a lease or a device is, by construction, about something a view reports -- and a list
 * would silently miss the next one added to `EventMap`. The cost of being generous is one
 * coalesced round trip; the cost of missing one is a view that stays wrong until the next tick.
 *
 * ADR 0010 §7 adds the three install events by name: the view lists the worker's installs in
 * progress, and an install that starts or ends changes that list.
 */
function changesCapacityOrLeases(event: string): boolean {
  return (
    event.startsWith("lease.") ||
    event.startsWith("device.") ||
    event === "memory.pressure-changed" ||
    INSTALL_EVENTS.has(event) ||
    (WORKER_VIEW_CATALOG_EVENTS as readonly string[]).includes(event) ||
    (WORKER_VIEW_BASELINE_EVENTS as readonly string[]).includes(event) ||
    (WORKER_VIEW_UPDATE_EVENTS as readonly string[]).includes(event)
  );
}

const INSTALL_EVENTS: ReadonlySet<string> = new Set([
  "component.install-started",
  "component.installed",
  "component.install-failed",
]);

interface RelayedEnvelope {
  readonly id: string;
  readonly timestamp: number;
  readonly event: string;
  readonly payload?: unknown;
  readonly module: string;
}

interface CatchUpGap {
  readonly reason: "page-cap" | "history-start" | "failed";
  readonly failure?: unknown;
}

/** why: a cursor whose id the worker no longer keeps is found by its time: the first event stamped at or after it. */
function splitAtCursor(
  page: readonly RelayedEnvelope[],
  cursor: RelayCursor,
): { readonly after: RelayedEnvelope[]; readonly reached: boolean } {
  const idAt = page.findIndex((envelope) => envelope.id === cursor.id);
  const reached = idAt >= 0 || page.some((envelope) => envelope.timestamp < cursor.timestamp);
  const newerAt = page.findIndex((envelope) => envelope.timestamp >= cursor.timestamp);
  const from = idAt >= 0 ? idAt + 1 : newerAt < 0 ? page.length : newerAt;
  return { after: page.slice(from), reached };
}

/** why: ADR 0109 §7: at most 40 pages of 500 per connect, so a long outage cannot keep the gateway reading one worker. */
const CATCH_UP_MAX_PAGES = 40;

const CATCH_UP_BATCH = 100;

/** why: the most one `events.replay` answers (`eventsPageQuery`'s bound). */
const CATCH_UP_PAGE_LIMIT = 500;

/** why: ADR 0109 §3: as many pushes as one catch-up can return (`CATCH_UP_MAX_PAGES` pages of `CATCH_UP_PAGE_LIMIT`); the push after that ends the hold. */
const HELD_PUSH_LIMIT = CATCH_UP_MAX_PAGES * CATCH_UP_PAGE_LIMIT;

const HELD_PUSH_LIMIT_MESSAGE = `a worker pushed more than ${HELD_PUSH_LIMIT} events before the catch-up ended`;

interface RefreshOptions {
  readonly includeCatalog?: boolean;
}

interface QueuedRefresh {
  readonly options: RefreshOptions;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

function queueRefresh(queued: QueuedRefresh | undefined, next: RefreshOptions): QueuedRefresh {
  const options = {
    includeCatalog: queued?.options.includeCatalog === true || next.includeCatalog === true,
  };
  if (queued !== undefined) return { ...queued, options };
  let resolve!: () => void;
  const done = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { done, options, resolve };
}

// why: the largest real worker reply is under 1 MB (an `events.replay` page, a `list.get` of the fleet maximum); this is the uplink's 8 MiB message cap, so a worker cannot feed the gateway an unbounded line.
const WORKER_REPLY_MAX_LINE_CHARS = 8 * 1024 * 1024;

/** why: the host opens the client (ADR 0106 §2); the reply cap that bounds a worker is still the gateway's to set. */
export function workerClientFactory(open: GatewayUplinkSession["client"]): WorkerClientFactory {
  return (connection, principal) =>
    open({
      connection,
      principal,
      maxLineChars: WORKER_REPLY_MAX_LINE_CHARS,
      protocolRange: workerProtocolRange(LAST_RELEASE, PROTOCOL_VERSION_RANGE),
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** why: real event payloads nest a handful of levels; far below any stack limit, far above real use. */
const MAX_RELAYED_PAYLOAD_DEPTH = 64;

/** why: iterative on purpose -- the answer must not depend on the stack. */
function exceedsDepth(value: unknown, limit: number): boolean {
  const pending: Array<[unknown, number]> = [[value, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, depth] = next;
    if (typeof node !== "object" || node === null) continue;
    if (depth >= limit) return true;
    for (const child of Object.values(node)) pending.push([child, depth + 1]);
  }
  return false;
}
