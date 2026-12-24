import type { Clock } from "../../../../ports/clock/index.js";
import type { Logger } from "../../../../ports/logging/index.js";

interface BootLineOptions {
  readonly clock: Clock;
  readonly limit: number;
  readonly logger: Logger | undefined;
}

/** why: ADR 0117: simulator boots on one worker take turns, first come first served, so a burst of leases is served one after another instead of all slowing each other down. */
export class BootLine {
  readonly #clock: Clock;
  readonly #limit: number;
  readonly #logger: Logger | undefined;
  readonly #waiting: (() => void)[] = [];
  #running = 0;

  constructor(options: BootLineOptions) {
    this.#clock = options.clock;
    this.#limit = options.limit;
    this.#logger = options.logger;
  }

  async take<T>(udid: string, run: () => Promise<T>): Promise<T> {
    const arrived = this.#clock.now();
    if (this.#running < this.#limit) {
      this.#running += 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    const started = this.#clock.now();
    try {
      this.#log(
        `ios boot line: ${udid} turn started after ${String(started - arrived)} ms waiting`,
      );
      return await run();
    } finally {
      this.#log(
        `ios boot line: ${udid} turn ended after ${String(this.#clock.now() - started)} ms`,
      );
      const next = this.#waiting.shift();
      // why: the turn passes to the next boot in line without being counted free in between.
      if (next === undefined) this.#running -= 1;
      else next();
    }
  }

  /** why: a sink that throws must never keep a turn, so a log line is best effort. */
  #log(message: string): void {
    try {
      this.#logger?.debug(message);
    } catch {
      // why: nothing to do; the turn goes on and passes to the next boot.
    }
  }
}
