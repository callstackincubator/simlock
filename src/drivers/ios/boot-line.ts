/** why: ADR 0117: simulator boots on one worker take turns, first come first served, so a burst of leases is served one after another instead of all slowing each other down. */
export class BootLine {
  readonly #limit: number;
  readonly #waiting: (() => void)[] = [];
  #running = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async take<T>(run: () => Promise<T>): Promise<T> {
    if (this.#running < this.#limit) {
      this.#running += 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    try {
      return await run();
    } finally {
      const next = this.#waiting.shift();
      // why: the turn passes to the next boot in line without being counted free in between.
      if (next === undefined) this.#running -= 1;
      else next();
    }
  }
}
