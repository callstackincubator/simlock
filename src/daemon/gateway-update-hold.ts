import type { UpdateHold } from "../leasing/index.js";

export interface GatewayUpdateHoldOptions {
  readonly leasing: Pick<UpdateHold, "holdForUpdateIfIdle" | "releaseUpdateHold">;
  /** why: an update of the worker's own keeps the same lease hold, so while one runs this neither takes nor gives back anything. */
  readonly updating: () => boolean;
  /** why: a component install or removal and a nuke hold no lease, and the updater's stop would end one halfway. */
  readonly operatorWorkRunning: () => boolean;
}

/** why: ADR 0125 §10: the gateway of this worker's install is about to stop it. The gateway's own hold keeps only its routing away; agents on this machine still ask the worker itself, so the worker takes no new lease from the moment it answers that it is idle. */
export class GatewayUpdateHold {
  #held: object | undefined;
  // why: a release that arrives while the take before it still waits for the lease lock must follow it, or the hold would outlive the gateway's interest.
  #calls: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: GatewayUpdateHoldOptions) {}

  /** why: `closed` is the gateway's connection: a gateway that is gone can release nothing, so its hold ends with it. */
  set(held: boolean, closed: AbortSignal | undefined): Promise<boolean> {
    return this.#inTurn(() => (held ? this.#take(closed) : this.#release()));
  }

  #inTurn(call: () => Promise<boolean>): Promise<boolean> {
    const result = this.#calls.then(call);
    this.#calls = result.catch(() => undefined);
    return result;
  }

  async #take(closed: AbortSignal | undefined): Promise<boolean> {
    const { leasing, operatorWorkRunning, updating } = this.options;
    if (updating()) return false;
    if (operatorWorkRunning()) return this.#release();
    // why: asked each time, since a manual update that failed has given back the one lease hold both keep, and a hold only remembered would let leases in. One that is not idle now has lost it, so nothing stays taken.
    if (!(await leasing.holdForUpdateIfIdle())) return this.#release();
    const hold = {};
    this.#held = hold;
    if (closed?.aborted === true) return this.#release();
    closed?.addEventListener(
      "abort",
      () => {
        void this.#inTurn(async () => this.#held === hold && this.#release()).catch(
          () => undefined,
        );
      },
      { once: true },
    );
    return true;
  }

  async #release(): Promise<boolean> {
    if (this.#held === undefined) return false;
    this.#held = undefined;
    if (!this.options.updating()) await this.options.leasing.releaseUpdateHold();
    return false;
  }
}
