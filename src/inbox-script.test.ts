import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { inboxItems } from "../.agents/scripts/inbox.mjs";

const NOW = "2026-11-18T12:00:00Z";
const TWO_DAYS_AGO = "2026-11-16T12:00:00Z";

function issue(number: number, labels: string[], extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `title ${number}`,
    state: "open",
    labels,
    assignees: [],
    author: "reporter",
    createdAt: TWO_DAYS_AGO,
    parent: null,
    pending: 0,
    triaged: false,
    pr: null,
    ...extra,
  };
}

function sections(issues: unknown[], runnable = {}) {
  const items = inboxItems({ now: NOW, me: "maintainer", issues, runnable });
  return items.map((i: { section: string; number: number }) => `${i.section}#${i.number}`);
}

describe("inbox.mjs", () => {
  it("puts each issue in the section of the person or agent it waits on", () => {
    expect(
      sections(
        [
          issue(1, ["bug:new"], { triaged: true }),
          issue(2, ["bug:new"]),
          issue(3, ["bug:new"], { assignees: ["agent"] }),
          issue(4, ["task:blocked"]),
          issue(5, ["bug:blocked", "upstream"]),
          issue(6, ["os:windows"]),
          issue(7, ["request:new"]),
          issue(8, ["feature:spec"]),
          issue(9, ["task:draft"], { parent: 8 }),
          issue(10, ["task:draft"]),
          issue(11, ["bug:ready"]),
          issue(12, ["feature:planned"]),
          issue(13, ["feature:planned"]),
          issue(14, ["bug:ready"], { state: "closed", pending: 2 }),
          issue(15, ["refactor:new"]),
          issue(16, ["bug:needs-info"]),
          issue(17, ["request:new", "fast-track"]),
          issue(18, ["request:new", "fast-track"], { assignees: ["agent"] }),
        ],
        { 12: [20, 21] },
      ),
    ).toEqual([
      "decide#1",
      "untriaged#2",
      "decide#4",
      "sort#6",
      "session#7",
      "session#8",
      "session#10",
      "run#11",
      "run#12",
      "decisions#14",
      "decide#15",
      "run#17",
    ]);
  });
});
