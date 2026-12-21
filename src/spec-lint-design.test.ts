import { describe, expect, it } from "vitest";

import { FEATURE, WORLD, feature, lintFeature } from "./test-spec-lint.js";

describe("spec-lint.mjs on a feature with design tables", () => {
  it("passes when ids, steps and hand-offs agree with its tasks, and before any task is posted", () => {
    expect(lintFeature(FEATURE, WORLD)).toEqual({
      status: 0,
      lines: ["N 200 Depends on: chain 2 of 2 tasks", "spec-lint: 0 blocking, 1 notes"],
    });
    expect(lintFeature(feature(["T1", "T2"]), { 200: { labels: ["feature:spec"] } })).toEqual({
      status: 0,
      lines: ["spec-lint: 0 blocking, 0 notes"],
    });
  });
});
