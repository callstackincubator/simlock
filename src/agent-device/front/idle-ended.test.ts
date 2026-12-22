import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import { IdleEndedLeases } from "./idle-ended.js";

// why: the bound is 1024 ends, and 1025 idle ends through a whole worker daemon take over a minute; the worker's own tests (`edge-idle.test.ts`) prove the set is read and written.
describe("the leases remembered as ended idle", () => {
  it("forgets the oldest when the 1025th lease ends idle", () => {
    const clock = new FakeClock(1_000);
    const ended = new IdleEndedLeases(clock, 1_000_000);
    for (let n = 1; n <= 1025; n += 1) ended.add(String(n));

    expect(ended.has("1")).toBe(false);
    expect(ended.has("2")).toBe(true);
    expect(ended.has("1025")).toBe(true);
  });
});
