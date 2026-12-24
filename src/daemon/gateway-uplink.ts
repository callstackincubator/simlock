import { createLink, type LinkConnection } from "../link/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { UplinkConnector } from "../ports/link/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { UplinkError } from "../ports/link/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { type GatewayLinkReport, GatewayState } from "./gateway-state.js";

export interface UplinkBackoff {
  readonly initialMs: number;
  /** why: Ceiling the delay grows to and stays at (ADR 0005 §4/§8: a worker whose token was revoked
   * keeps retrying *at the cap* -- an operator may mint a new token at any time, and a worker
   * that gave up would then need a restart nobody would think to perform). */
  readonly maxMs: number;
  readonly multiplier: number;
}

const DEFAULT_UPLINK_BACKOFF: UplinkBackoff = {
  initialMs: 1_000,
  maxMs: 30_000,
  multiplier: 2,
};

export interface GatewayUplinkOptions {
  readonly clock: Clock;
  readonly connector: UplinkConnector;
  readonly url: string;
  readonly token: string;
  readonly label?: string;
  /** why: `gateway.headers` is sent on every dial, not only the first. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly workerId: string;
  readonly accept: (connection: LinkConnection, report: GatewayLinkReport) => void;
  readonly logger?: Logger;
  readonly backoff?: UplinkBackoff;
  /** why: H1: how long a connection must stay up before `#attempt` resets to 0. Defaults to the
   * backoff's own cap (`backoff.maxMs`) so a link that never survives that long never looks
   * "recovered" -- an accept-then-immediately-close loop grows into, and stays at, the cap
   * instead of redialling forever at `backoff.initialMs`. */
  readonly minStableMs?: number;
  /**
   * why: Jitter source, injected so a test gets a deterministic schedule. Defaults to `Math.random`.
   * Jitter matters here for the same reason it does in any reconnect loop: a gateway restart
   * disconnects every worker at once, and an unjittered fleet would redial in lockstep forever.
   */
  readonly random?: () => number;
}

export class GatewayUplink {
  readonly state: GatewayState;
  readonly #logger: Logger;
  readonly #backoff: UplinkBackoff;
  readonly #minStableMs: number;
  readonly #random: () => number;
  #attempt = 0;
  #timer: TimerHandle | undefined;
  #connection: LinkConnection | undefined;
  #stopped = false;
  /** why: Guards against two dials in flight at once -- a `close` arriving while a dial is pending
   * would otherwise schedule a second one beside it. */
  #dialing = false;
  /**
   * why: H1: armed on a successful connect, cancelled on close. `#attempt` used to reset to 0 the
   * moment `connect()` resolved, regardless of how long the link actually stayed up -- so a
   * gateway that accepts the TCP/WebSocket upgrade and then immediately closes it (a proxy
   * misconfiguration, a protocol-version mismatch the gateway itself does not retry past, a
   * backend that flaps) never grew its delay past `backoff.initialMs`: every cycle looked like
   * "back to full health" a moment before failing again, redialling at ~0.75s forever instead of
   * backing off. `#attempt` now only resets once the link has stayed up long enough for this
   * timer to fire -- if the close beats it, the timer is cancelled and `#attempt` carries over
   * into the next delay calculation unchanged.
   */
  #stableTimer: TimerHandle | undefined;

  constructor(private readonly options: GatewayUplinkOptions) {
    this.state = new GatewayState({ clock: options.clock, token: options.token });
    this.#logger = options.logger ?? new NoopLogger();
    this.#backoff = options.backoff ?? DEFAULT_UPLINK_BACKOFF;
    this.#minStableMs = options.minStableMs ?? this.#backoff.maxMs;
    this.#random = options.random ?? Math.random;
  }

  /**
   * why: Dials now, and keeps redialling for the daemon's lifetime. Deliberately synchronous and
   * fire-and-forget: a worker whose gateway is down must still come up and serve its local
   * agents, so nothing in the daemon's startup path ever waits on this.
   */
  start(): void {
    if (this.#stopped) return;
    void this.#dial();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer !== undefined) {
      this.options.clock.cancel(this.#timer);
      this.#timer = undefined;
    }
    if (this.#stableTimer !== undefined) {
      this.options.clock.cancel(this.#stableTimer);
      this.#stableTimer = undefined;
    }
    const connection = this.#connection;
    this.#connection = undefined;
    await connection?.close();
  }

  async #dial(): Promise<void> {
    if (this.#stopped || this.#dialing || this.#connection !== undefined) return;
    this.#dialing = true;
    this.#attempt += 1;
    try {
      const connection = await this.options.connector.connect({
        url: this.options.url,
        token: this.options.token,
        workerId: this.options.workerId,
        ...(this.options.label === undefined ? {} : { label: this.options.label }),
        headers: this.options.headers,
      });
      if (this.#stopped) {
        // why: A stop that landed while the dial was in flight: close what we just opened rather
        // than handing a connection to a daemon that is shutting down.
        await connection.close();
        return;
      }
      const link = createLink(connection, {
        clock: this.options.clock,
        end: "worker",
        logger: this.#logger,
      });
      this.#connection = link;
      // why: opened before the close listener and `accept`: a link that is already closed calls the first at once, and a `hello` that is already here is read inside the second.
      const report = this.state.linkOpened();
      link.onClose(() => {
        report.closed();
        this.#onClosed();
      });
      this.#logger.info("Uplink to gateway opened", {
        url: this.options.url,
        workerId: this.options.workerId,
      });
      this.options.accept(link, report);
      // why: H1: `#attempt` resets only once this link has actually stayed up for `#minStableMs` --
      // not the instant `connect()` resolves. Cancelled in `#onClosed`/`stop` if the close
      // beats it, which is exactly the accept-then-immediately-close case this guards against.
      this.#stableTimer = this.options.clock.setTimer(this.#minStableMs, () => {
        this.#stableTimer = undefined;
        this.#attempt = 0;
      });
    } catch (error: unknown) {
      this.state.dialFailed(error);
      const delayMs = this.#nextDelayMs();
      // why: `warn`, not `error`: a gateway that is down is an expected state for a worker, which
      // goes on serving its local agents throughout (unless `gateway.localLeases` is `deny`, which refuses new local leases even then). The `reason` is what tells an operator a
      // revoked token apart from an unreachable gateway -- both retry, only one is fixable by
      // waiting.
      this.#logger.warn("Uplink to gateway failed; retrying", {
        url: this.options.url,
        reason: error instanceof UplinkError ? error.code : "unknown",
        message: errorMessage(error),
        retryInMs: delayMs,
      });
      this.#scheduleRetry(delayMs);
    } finally {
      this.#dialing = false;
    }
  }

  #onClosed(): void {
    this.#connection = undefined;
    if (this.#stableTimer !== undefined) {
      this.options.clock.cancel(this.#stableTimer);
      this.#stableTimer = undefined;
    }
    if (this.#stopped) return;
    const delayMs = this.#nextDelayMs();
    this.#logger.info("Uplink to gateway closed; reconnecting", {
      url: this.options.url,
      retryInMs: delayMs,
    });
    this.#scheduleRetry(delayMs);
  }

  #scheduleRetry(delayMs: number): void {
    if (this.#stopped || this.#timer !== undefined) return;
    this.#timer = this.options.clock.setTimer(delayMs, () => {
      this.#timer = undefined;
      void this.#dial();
    });
  }

  /**
   * why: Exponential up to the cap, then jittered across the lower half of the resulting window
   * (`[delay/2, delay]`). Half-window rather than full: a fleet redialling after a gateway
   * restart must spread out, but a worker should not idle for a full cap's worth of seconds
   * when the gateway is already back.
   */
  #nextDelayMs(): number {
    const exponential =
      this.#backoff.initialMs * this.#backoff.multiplier ** Math.max(0, this.#attempt - 1);
    const capped = Math.min(this.#backoff.maxMs, exponential);
    return Math.round(capped * (0.5 + this.#random() * 0.5));
  }
}
