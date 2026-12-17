import { describe, expect, it } from "vitest";

import {
  FEATURE,
  FENCE,
  SOCKET_TASK,
  TASK,
  WORLD,
  feature,
  lintFeature,
  swap,
} from "./test-spec-lint.js";

const socket = (...depends: string[]) => ({
  body: SOCKET_TASK.replace("- #100\n", `- #100\n${depends.map((d) => `- ${d}\n`).join("")}`),
});

describe("spec-lint.mjs on a feature", () => {
  it.each([
    [
      "no Request line",
      FEATURE.replace("Request: none", "From the inbox."),
      WORLD,
      "B 200 body: the first line is not `Request: #<n>` or `Request: none`",
    ],
    [
      "open questions on a planned feature",
      FEATURE.replace("## Open questions\n", "## Open questions\n\n- Which port?\n"),
      WORLD,
      "B 200 Open questions: not empty on a planned feature; settle them, or move the feature back to feature:spec",
    ],
    [
      "empty Words used",
      FEATURE.replace("## Words used\n\nnone\n", "## Words used\n"),
      WORLD,
      "B 200 Words used: empty; list the terms, or write `none`",
    ],
    [
      "no mermaid in How it works",
      FEATURE.replace(`${FENCE}mermaid`, FENCE),
      WORLD,
      "B 200 How it works for the user: no ```mermaid block; add the user's flow",
    ],
    [
      "a sub-issue with no Tests line for its row",
      FEATURE,
      { ...WORLD, 102: { body: SOCKET_TASK.replace(/- B3: .*\n/, "") } },
      "B 102 Behaviours: #102 has no Tests line for B3; add it",
    ],
    [
      "an Interfaces row, after its Shown on cell, used by a task that does not depend on its task",
      swap(
        "| `src/core/config/config.ts` | #102 | — |",
        "| `src/core/config/config.ts` | #102 | #100 |",
      )(FEATURE),
      WORLD,
      "B 100 Depends on: #100 uses I1, which #102 provides, but does not depend on it; add #102",
    ],
    [
      "a row naming no sub-issue",
      feature(["#100", "#103"]),
      WORLD,
      'B 200 Behaviours: a row\'s Task cell "#103" names no sub-issue; name one',
    ],
    [
      "a sub-issue with no row",
      swap(
        "| present; absent (today: unknown method) | #102 |",
        "| present; absent (today: unknown method) | #100 |",
      )(FEATURE),
      WORLD,
      "B 200 Behaviours: #102 has no row; add its behaviours",
    ],
    [
      "a Depends on number that does not exist",
      FEATURE,
      { ...WORLD, 102: socket("#999") },
      "B 102 Depends on: #999 does not exist; fix the line",
    ],
    [
      "a cycle",
      FEATURE,
      { ...WORLD, 100: { body: TASK.replace("## Depends on\n", "## Depends on\n\n- #102\n") } },
      "B 100 Depends on: a cycle: #100 → #102 → #100; drop one of its lines",
    ],
    [
      "a closed dependency",
      FEATURE,
      { ...WORLD, 102: socket("#300"), 300: { state: "closed" } },
      "N 102 Depends on: #300 is closed, so the line orders nothing; drop it",
    ],
    [
      "an open dependency of another feature",
      FEATURE,
      { ...WORLD, 102: socket("#301"), 301: { parent: 400 } },
      "N 102 Depends on: depends-outside #301 (open, feature #400)",
    ],
  ])("reports %s", (_name, body, world, expected) => {
    const result = lintFeature(body, world);

    expect(result.lines).toContain(expected);
    expect(result.status).toBe(expected.startsWith("B") ? 1 : 0);
  });
});
