import { vi } from "vitest";

// why: a setup file of the unit and console DOM lanes. `vi.waitFor` looks again every 50 ms, so a
// test that waits for something a few milliseconds away idles for the rest, hundreds of times a
// run. Under Vitest's fake timers the interval is also how far each look moves the clock, so there
// it keeps its default.
const QUICK_MS = 5;
const KEY = Symbol.for("simlock.test-support.quick-waits");
const scope = globalThis as { [KEY]?: true };

type Options = number | { interval?: number; timeout?: number; message?: string } | undefined;

function quick(options: Options): Options {
  if (vi.isFakeTimers()) return options;
  return { interval: QUICK_MS, ...(typeof options === "number" ? { timeout: options } : options) };
}

if (scope[KEY] === undefined) {
  scope[KEY] = true;
  const { waitFor, waitUntil } = vi;
  vi.waitFor = (callback, options) => waitFor(callback, quick(options));
  vi.waitUntil = (callback, options) => waitUntil(callback, quick(options));
}
