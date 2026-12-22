import { describe, expect, it } from "vitest";

import { FOOTER, TASK, lint, lintTask, write } from "./test-spec-lint.js";

describe("spec-lint.mjs on a task", () => {
  it("a planned journey needs a settled example, including when open questions precede the footer", () => {
    const feature = (open: string) =>
      lint([
        "50",
        "--feature",
        "--world",
        write("world.json", JSON.stringify({ 50: { labels: ["feature:planned"], subIssues: [] } })),
        "--body-file",
        write(
          "feature.md",
          `Request: none
## Journey
Release the only slot while B waits.
## Out of scope
Other platforms
## Completion conditions
- B receives a usable lease.
## Decisions
none
## Open questions
${open}

${FOOTER}`,
        ),
      ]);
    expect(feature("none").status).toBe(0);
    expect(feature("Which worker?").status).toBe(1);
  });
  it("accepts a worked journey without design rows but still rejects missing proof or an incorrect parent", () => {
    const example = `Part of #50.
## Scope
Return capacity on release.
## Journey
Start with one slot. Release A while B waits.
## Depends on
none
## Done when
- B receives a usable lease and the queue is empty.
${FOOTER}`;
    expect(lintTask(example).status).toBe(0);
    const dependency = (line: string) => lintTask(example.replace("none", line));
    expect(dependency("- #51 because: exposes the queue").status).toBe(0);
    expect(dependency("Wait for #51").status).toBe(1);
    expect(dependency("- #51 because: exposes the queue\n- after #52").status).toBe(1);
    const empty = example.replace(/Start with one slot.+/, "### Modules touched\n- `src/a.ts`");
    expect(lintTask(empty).lines).toContain("B 100 Journey: give one nonempty ## Journey");
    expect(lintTask(example.replace(/- B receives.+/, "")).status).toBe(1);
    expect(lintTask(example.replace("#50", "#51")).status).toBe(1);
  });
  it("passes a body that meets every structural rule, with no line printed but the count", () => {
    expect(lintTask(TASK)).toEqual({ status: 0, lines: ["spec-lint: 0 blocking, 0 notes"] });
  });
});
