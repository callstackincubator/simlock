import { vi } from "vitest";

import { promiseState } from "./promise-state.js";

export interface SteppedClock {
  now(): number;
  advance(milliseconds: number): void;
}

export interface AdvanceUntilOptions {
  /** why: the caller's claim, in fake time: the wait ends within this much of it, or the helper throws. */
  readonly withinMs: number;
  readonly stepMs: number;
  /** why: real work only the test can name (a reply from another process, bytes on their way between two sockets); the clock stays still while it returns true. */
  readonly pending?: () => boolean;
}

// why: what `process.getActiveResourcesInfo()` calls work that has started and not finished: a file,
// DNS, connect, write or crypto request, and a callback queued with `setImmediate`. A socket, a
// server and a real timer are left out: they stay for as long as they are open or armed.
const IN_FLIGHT = /Req|(?:Connect|Write|Shutdown|Send)Wrap$|Job$|^Immediate$/;

// why: `vi.dynamicImportSettled` waits one real timer turn, so every callback that was ready has
// run, and then for each lazy `import()` still loading, which Node cannot see: under vitest a
// module arrives over the worker's channel. The loop ends on the first turn that finds nothing in
// flight, however many turns the work before it took.
async function realWorkDone(pending: () => boolean): Promise<void> {
  do {
    await vi.dynamicImportSettled();
  } while (pending() || process.getActiveResourcesInfo().some((name) => IN_FLIGHT.test(name)));
}

/**
 * why: Test-only (excluded from the build). Code that sleeps on a fake clock between pieces of
 * real work (a file read, a lazy import, a connect) is driven by advancing the clock in steps, and
 * a loop that gives each step a fixed number of event-loop turns lets fake time run on while that
 * work is still in flight: on a busy machine the fake deadline passes before the work does. This
 * moves the clock only once the work the last step started has finished, so how long the machine
 * takes changes nothing the test can see.
 *
 * It returns when `until` settles (a rejection too: the caller awaits it to read which) or
 * returns true, and throws when `withinMs` of fake time has passed first. A wait on the real
 * clock or on another process is invisible here: name it with `pending`.
 */
export async function advanceUntil(
  clock: SteppedClock,
  until: Promise<unknown> | (() => boolean),
  { withinMs, stepMs, pending = () => false }: AdvanceUntilOptions,
): Promise<void> {
  const done = typeof until === "function" ? until : settled(until);
  const start = clock.now();
  await realWorkDone(pending);
  while (!done()) {
    const left = start + withinMs - clock.now();
    if (left <= 0) {
      throw new Error(
        `still waiting after ${String(withinMs)} ms of fake time (the clock is at ${String(clock.now())} ms)`,
      );
    }
    clock.advance(Math.min(stepMs, left));
    await realWorkDone(pending);
  }
}

function settled(promise: Promise<unknown>): () => boolean {
  const observed = promiseState(promise);
  return () => observed.state !== "pending";
}
