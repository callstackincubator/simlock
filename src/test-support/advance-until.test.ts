import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { advanceUntil } from "./advance-until.js";

function sleep(clock: FakeClock, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(milliseconds, resolve);
  });
}

// why: the shape the helper exists for: real work, then a sleep on the fake clock, over and over.
// It ends at `rounds * 50` ms only when no fake time passed while any of the work was in flight.
async function workThenSleep(
  clock: FakeClock,
  rounds: number,
  work: () => Promise<unknown>,
): Promise<number> {
  for (let round = 0; round < rounds; round += 1) {
    await work();
    await sleep(clock, 50);
  }
  return clock.now();
}

describe("advanceUntil", () => {
  it("moves the clock only once the real work before each sleep has finished, whether that is file reads, queued callbacks or a lazy import", async () => {
    const work: Record<string, () => Promise<unknown>> = {
      "file reads": async () => {
        for (let read = 0; read < 40; read += 1) await readFile(fileURLToPath(import.meta.url));
      },
      "queued callbacks": async () => {
        for (let hop = 0; hop < 40; hop += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      },
      "a lazy import": () => import("./fixtures/slow-import.js"),
    };

    for (const [label, run] of Object.entries(work)) {
      const clock = new FakeClock(0);
      const finished = workThenSleep(clock, 4, run);

      await advanceUntil(clock, finished, { withinMs: 200, stepMs: 50 });

      expect(await finished, label).toBe(200);
      expect(clock.now(), label).toBe(200);
    }
  });

  it("keeps the clock still while the caller's pending work is unfinished", async () => {
    const clock = new FakeClock(0);
    const readings: number[] = [];

    await advanceUntil(clock, () => clock.now() >= 100, {
      withinMs: 100,
      stepMs: 50,
      pending: () => {
        readings.push(clock.now());
        return readings.length < 10;
      },
    });

    expect(readings.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 0));
    expect(clock.now()).toBe(100);
  });

  it("returns for a wait that ends at the fake time allowed, and throws for one a millisecond later without stepping past the limit", async () => {
    const atLimit = new FakeClock(1_000);
    await advanceUntil(atLimit, sleep(atLimit, 120), { withinMs: 120, stepMs: 50 });
    expect(atLimit.now()).toBe(1_120);

    const pastLimit = new FakeClock(1_000);
    await expect(
      advanceUntil(pastLimit, sleep(pastLimit, 121), { withinMs: 120, stepMs: 50 }),
    ).rejects.toThrow("still waiting after 120 ms of fake time (the clock is at 1120 ms)");
    expect(pastLimit.now()).toBe(1_120);
  });

  it("returns when the promise rejects and leaves the rejection for the caller to read", async () => {
    const clock = new FakeClock(0);
    const failing = sleep(clock, 50).then(() => {
      throw new Error("the command failed");
    });

    await advanceUntil(clock, failing, { withinMs: 100, stepMs: 50 });

    expect(clock.now()).toBe(50);
    await expect(failing).rejects.toThrow("the command failed");
  });
});
