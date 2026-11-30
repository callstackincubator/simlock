import { describe, expect, it } from "vitest";

import { boundFailureMessage } from "./index.js";

// why: the cost of the mask grows with the text only if it is real time against a long text, so it lives in the timing project: a mask that rescans the word for each `://`, `:` or `@` took seconds on these inputs.
describe("boundFailureMessage's cost", () => {
  it.each([
    { name: "schemes", text: "a://".repeat(200_000) },
    { name: "colons", text: "a:".repeat(300_000) },
    { name: "at signs", text: "a@".repeat(300_000) },
    { name: "user info starts", text: "http://u:".repeat(100_000) },
    { name: "one span with no at sign", text: `http://${"u:".repeat(300_000)}` },
    { name: "plain words", text: "a.".repeat(200_000) },
  ])("masks and bounds a 400,000-character text of $name in under a second", ({ text }) => {
    const started = performance.now();
    const bounded = boundFailureMessage(text, 2048);

    expect(bounded.length).toBeLessThanOrEqual(2048);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
