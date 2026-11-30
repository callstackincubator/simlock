import { describe, expect, it } from "vitest";

import { boundFailureMessage } from "./index.js";

// why: the cost of the mask grows with the text only if it is real time against a long text, so it lives in the timing project: a quadratic mask took 11 s on this input.
describe("boundFailureMessage's cost", () => {
  it("masks and bounds a 400,000-character text in under a second", () => {
    const started = performance.now();
    const bounded = boundFailureMessage("a.".repeat(200_000), 2048);

    expect(bounded.length).toBeLessThanOrEqual(2048);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
