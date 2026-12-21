import { describe, expect, it } from "vitest";

import { FEATURE, WORLD, lintFeature } from "./test-spec-lint.js";

const OTHER = {
  300: {
    body: "## Interfaces\n\n| Id | What | Task |\n| -- | -- | -- |\n| I1 | `ping` bumps the protocol by one | #301 |\n",
  },
  301: { labels: ["task:ready"], parent: 300, body: "## Depends on\n" },
};

const PAIR =
  "B 102 Depends on: #102 and #301 both bump the protocol and neither depends on the other; put one under the other's Depends on";

describe("spec-lint.mjs on the order of a feature's tasks", () => {
  it("orders a journey protocol change against ready work in either format", () => {
    const task = { ...WORLD[102], body: "## Journey\nAdding ping bumps the protocol by one." };
    const feature = `Request: none
## Journey
A client pings a worker.
## Out of scope
none
## Completion conditions
- The worker replies.
## Decisions
none
## Open questions
none

*Written by an agent.*`;
    const world = { ...WORLD, ...OTHER, 102: task };
    expect(lintFeature(feature, world).lines).toContain(PAIR);
    const outside = { 300: { body: feature }, 301: { ...OTHER[301], body: task.body } };
    expect(lintFeature(FEATURE, { ...WORLD, ...outside }).lines).toContain(PAIR);
    const ordered = { ...task, body: task.body + "\n## Depends on\n- #301 because: protocol" };
    expect(lintFeature(feature, { ...world, 102: ordered }).status).toBe(0);
  });
});
