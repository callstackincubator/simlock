import type { StatusGateway } from "../contract/index.js";
import type { ProtocolRange } from "../contract/protocol/index.js";
import type { Clock } from "../ports/clock/index.js";
import { UplinkError } from "../ports/link/index.js";
import { errorMessage } from "../shared/error-message/index.js";

/** why: what one link tells about itself. Each link has its own, so one that has closed or been replaced has no way to change the state of the next. */
export interface GatewayLinkReport {
  /** why: the gateway's `hello` shared a protocol version. Not `connected` yet: the gateway has shown nothing that says it took the answer. */
  helloShared(): void;
  helloUnshared(gateway: ProtocolRange, worker: ProtocolRange): void;
  /** why: this worker answered a call of the gateway. Every call after the first changes nothing. */
  answered(): void;
  closed(): void;
}

/** why: the one holder of whether this worker is connected to its gateway (#2821). In memory only: a restarted worker has not joined until it joins again. */
export class GatewayState {
  #current: StatusGateway;
  #link: symbol | undefined;

  constructor(private readonly options: { readonly clock: Clock; readonly token: string }) {
    this.#current = { since: options.clock.now(), state: "connecting" };
  }

  current(): StatusGateway {
    return this.#current;
  }

  dialFailed(error: unknown): void {
    this.#link = undefined;
    if (error instanceof UplinkError && error.code === "rejected") {
      this.#set("refused", refusedReason(error));
    } else {
      this.#set("unreachable", unreachableReason(error));
    }
  }

  linkOpened(): GatewayLinkReport {
    const link = Symbol("gateway link");
    this.#link = link;
    this.#set("connecting");
    let shared = false;
    const whileCurrent = (report: () => void): void => {
      if (this.#link === link) report();
    };
    return {
      answered: () =>
        whileCurrent(() => {
          // why: a gateway that shares no version still gets an answer to the frozen calls (ADR 0042 §1).
          if (shared) this.#set("connected");
        }),
      closed: () =>
        whileCurrent(() => {
          this.#link = undefined;
          this.#set("connecting");
        }),
      helloShared: () =>
        whileCurrent(() => {
          shared = true;
        }),
      helloUnshared: (gateway, worker) =>
        whileCurrent(() => {
          this.#set(
            "incompatible",
            `the gateway speaks protocol ${rangeText(gateway)} and this worker speaks ${rangeText(worker)}; update the gateway first, then the worker`,
          );
        }),
    };
  }

  #set(state: StatusGateway["state"], reason?: string): void {
    // why: a worker that is refused at every retry has been refused since the first one.
    const since = this.#current.state === state ? this.#current.since : this.options.clock.now();
    this.#current = {
      since,
      state,
      // why: no error is known to carry the token; this holds for the ones nobody has met yet, and here, before the answer cuts the text, no half of a token can stay.
      ...(reason === undefined ? {} : { reason: reason.replaceAll(this.options.token, "***") }),
    };
  }
}

function rangeText({ min, max }: ProtocolRange): string {
  return min === max ? String(min) : `${String(min)}-${String(max)}`;
}

function refusedReason(error: UplinkError): string {
  switch (error.httpStatus) {
    case 401:
      return "the gateway does not know this token (HTTP 401); a sign-in proxy in front of the gateway can answer this too";
    case 403:
      // why: the worker cannot tell the causes of a 403 apart, so it names each.
      return "the token is not a worker token, or another worker uses it (HTTP 403); a sign-in proxy in front of the gateway can answer this too";
    default:
      return error.message;
  }
}

function unreachableReason(error: unknown): string {
  if (error instanceof UplinkError && error.httpStatus !== undefined) {
    return `the address answered HTTP ${String(error.httpStatus)} and opened no connection to a gateway`;
  }
  return errorMessage(error);
}
