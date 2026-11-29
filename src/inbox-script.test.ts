import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { digestReport, inboxItems, inboxReport } from "../.agents/scripts/inbox.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "inbox.mjs");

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

const pr = (draft: boolean, head: string, updatedAt = NOW) => ({ pr: { draft, head, updatedAt } });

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
    ]);
  });

  it("lists a PR only when a person has to act on it", () => {
    const mine = { author: "maintainer" };
    const idle = "2026-11-10T12:00:00Z";

    const items = inboxItems({
      now: NOW,
      me: "maintainer",
      issues: [
        issue(1, [], pr(false, "fix/x")),
        issue(2, [], pr(true, "fix/y")),
        issue(3, [], { ...mine, ...pr(false, "bug/3") }),
        issue(4, [], { ...mine, ...pr(false, "feature/9-adr") }),
        issue(5, [], { ...mine, ...pr(true, "chore/audit-tests", idle) }),
        issue(6, [], { ...mine, ...pr(true, "chore/audit-tests") }),
        issue(7, ["needs-hardware"], { ...mine, ...pr(true, "task/7") }),
      ],
    });

    expect(
      items.map((i: { number: number; action: string }) => `${i.number}: ${i.action}`),
    ).toEqual([
      "1: review it",
      "3: ready, not merged: merge it, or read why the gate held it",
      "5: routine PR stuck in draft: finish or close it",
      "7: run the slow lane: verify-hardware",
    ]);
  });

  it("marks what is new since the saved snapshot and names what left", () => {
    const items = inboxItems({
      now: NOW,
      me: "maintainer",
      issues: [issue(7, ["request:new"]), issue(8, ["feature:spec"])],
    });

    const first = inboxReport(items, null);
    const later = inboxReport(items, ["session#7", "sort#8"]);

    expect(first.text.split("\n")[0]).toBe("Inbox: 2 items, 0 new, 0 gone. Changed: no");
    expect(first.keys).toEqual(["session#7", "session#8"]);
    expect(later.text).toBe(
      [
        "Inbox: 2 items, 1 new, 1 gone. Changed: yes",
        "",
        "## session",
        "  #7 2d request:new | spec-session, or close it | title 7",
        "+ #8 2d feature:spec | spec-session to finish the spec | title 8",
        "",
        "Gone: sort#8",
      ].join("\n"),
    );
  });
});

const FOOTER = "\n\n*Written by an agent.*\n";
const REPORT = (oneFix: string) =>
  [
    "## Reproduction",
    "x",
    "## Root cause",
    "x",
    "## Simplest fix",
    "x",
    "## Alternatives rejected",
    "x",
    "## Risk",
    "x",
    "## Fast track",
    "- Defect: yes",
    "- Fix tried: yes",
    "- Nothing public added or broken: yes",
    "- No ADR or rule changed: yes",
    `- One fix: ${oneFix}`,
  ].join("\n") + FOOTER;

function merged(number: number, extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `fix ${number}`,
    additions: 10 + number,
    deletions: 2,
    files: 1,
    body: `Closes #9${FOOTER}`,
    notes: [],
    ...extra,
  };
}

const run = (
  sha: string,
  workflow: string,
  conclusion: string,
  createdAt: string,
  jobs: string[] = [],
) => ({
  sha,
  title: `commit ${sha}`,
  workflow,
  conclusion,
  createdAt,
  jobs,
});

function digest(world: Record<string, unknown>) {
  const full = { now: NOW, since: TWO_DAYS_AGO, me: "maintainer", issues: [], ...world };
  return digestReport(full, inboxItems(full)).split("\n");
}

describe("inbox.mjs --digest", () => {
  it("lists the merged PRs an agent wrote that no person commented on or reviewed", () => {
    const lines = digest({
      merged: [
        merged(1, { files: 3 }),
        merged(2, {
          notes: [
            { bot: true, body: "Walkthrough" },
            { bot: false, body: `## Review notes${FOOTER}` },
          ],
        }),
        merged(3, { notes: [{ bot: false, body: "merge it" }] }),
        merged(4, { notes: [{ bot: false, body: "" }] }),
        merged(5, { body: "Bumps x from 1 to 2." }),
      ],
    });

    expect(lines.slice(0, 4)).toEqual([
      "Digest, 2026-11-16 12:00 UTC to 2026-11-18 12:00 UTC",
      "Merged with no person: 2 of 5 merged PRs",
      "  #1 +11 -2, 3 files | fix 1",
      "  #2 +12 -2, 1 file | fix 2",
    ]);
  });

  it("gives each held item its reason and its one action", () => {
    const mine = { author: "maintainer" };
    const handoff = "## Handoff\n\n**Done:** a\n\n**Blocked on:** an iPhone on USB\n";
    const bulleted = "## Handoff\n\n**Blocked on**\n- the maintainer picks A or B\n";

    const lines = digest({
      issues: [
        issue(1, ["bug:new"], { triaged: true, report: REPORT("no — two fixes fit") }),
        issue(2, ["bug:new"], { triaged: true, report: REPORT("yes") }),
        issue(3, ["task:blocked"], { handoff }),
        issue(4, ["bug:blocked"], { handoff: bulleted }),
        issue(5, ["bug:blocked"]),
        issue(6, ["refactor:new"]),
        issue(7, ["needs-hardware"], { ...mine, ...pr(true, "task/7") }),
        issue(8, [], {
          ...mine,
          pr: {
            draft: false,
            head: "bug/8",
            updatedAt: NOW,
            body: "### Status\n\nGate: held, 300 lines\n",
          },
        }),
        issue(9, [], pr(false, "fix/x")),
        issue(10, ["request:new"]),
        issue(11, [], { ...mine, ...pr(false, "bug/11") }),
        issue(12, [], { ...mine, ...pr(true, "chore/audit-tests", "2026-11-10T12:00:00Z") }),
      ],
    });

    expect(lines.slice(2, 14)).toEqual([
      "Held: 11",
      "  #1 bug:new | One fix: no — two fixes fit | read the triage report: add bug:ready, or reply",
      "  #2 bug:new | every Fast track line is yes; the entry check did not run | read the triage report: add bug:ready, or reply",
      "  #3 task:blocked | Blocked on: an iPhone on USB | read the handoff, clear the blocker",
      "  #4 bug:blocked | Blocked on: the maintainer picks A or B | read the handoff, clear the blocker",
      "  #5 bug:blocked | no handoff says what blocks it | read the handoff, clear the blocker",
      "  #6 refactor:new | proposed | set refactor:ready, or close it",
      "  #7 yours | needs the slow lane | run the slow lane: verify-hardware",
      "  #8 yours | Gate: held, 300 lines | ready, not merged: merge it, or read why the gate held it",
      "  #9 @reporter | opened by @reporter | review it",
      "  #11 yours | its Status has no Gate line | ready, not merged: merge it, or read why the gate held it",
      "  #12 yours | in draft, quiet for 8 days | routine PR stuck in draft: finish or close it",
    ]);
  });

  it("gives each new decision as its question and the option taken, and counts the issues that still mark one pending", () => {
    const lines = digest({
      issues: [
        issue(1, ["bug:ready"], { state: "closed", pending: 2 }),
        issue(2, [], { state: "closed", pending: 1 }),
      ],
      decisions: [
        {
          number: 40,
          body: "## Decision taken\n\n**Question:** does a failed request plan again?\n\n**Options:**\n1. no\n\n**Taken:** 1. It is closest to today.\n",
        },
        {
          number: 41,
          body: "## Decision taken\n\nQuestion (review R3): which root?\n\nTaken: B.\n",
        },
        { number: 42, body: "## Decision taken\n\nThe spec is silent on the order.\n" },
        {
          number: 43,
          body: "## Decision taken\n\n**Question.** Fix them here too?\n\n- **Leave them out (taken):** as today.\n- **Fix them:** one line.\n",
        },
      ],
    });

    expect(lines.slice(3, 8)).toEqual([
      "Decisions taken: 4 new, 2 issues mark one pending",
      "  #40 | does a failed request plan again? → 1. It is closest to today. | confirm or reverse",
      "  #41 | which root? → B. | confirm or reverse",
      "  #42 | The spec is silent on the order. → see the comment | confirm or reverse",
      "  #43 | Fix them here too? → Leave them out | confirm or reverse",
    ]);
  });

  it("names each failed run on main with its failed jobs, and says red only while a workflow's newest run failed", () => {
    const red = digest({
      main: [
        run("aaaaaaa1", "CI", "failure", "2026-11-17T10:00:00Z", ["E2E (2/3)", "Unit tests"]),
        run("bbbbbbb2", "CI", "success", "2026-11-17T09:00:00Z"),
        run("ccccccc3", "CI", "cancelled", "2026-11-17T11:00:00Z"),
        run("ddddddd4", "Website", "success", "2026-11-17T10:00:00Z"),
      ],
    });
    const green = digest({
      main: [
        run("aaaaaaa1", "CI", "failure", "2026-11-17T10:00:00Z"),
        run("eeeeeee5", "CI", "success", "2026-11-17T12:00:00Z"),
      ],
    });

    expect(red.slice(4)).toEqual([
      "Red main: 1 of 3 runs on main pushes failed; main is red now",
      "  aaaaaaa CI: E2E (2/3), Unit tests | commit aaaaaaa1",
    ]);
    expect(green.slice(4)).toEqual([
      "Red main: 1 of 2 runs on main pushes failed; main is green now",
      "  aaaaaaa CI: no failed job named | commit aaaaaaa1",
    ]);
  });

  it("prints the digest above the list, and --save records when it ran without losing it on a later plain save", () => {
    const dir = mkdtempSync(join(tmpdir(), "inbox-"));
    const input = join(dir, "world.json");
    const state = join(dir, "state.json");
    writeFileSync(
      input,
      JSON.stringify({
        now: NOW,
        since: TWO_DAYS_AGO,
        me: "maintainer",
        issues: [issue(7, ["request:new"])],
        merged: [merged(1)],
      }),
    );
    const script = (...args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, "--input", input, "--state", state, ...args], {
        cwd: ROOT,
        encoding: "utf8",
      }).stdout.split("\n");

    const out = script("--digest", "--save");
    script("--save");

    expect(out.slice(0, 3)).toEqual([
      "Digest, 2026-11-16 12:00 UTC to 2026-11-18 12:00 UTC",
      "Merged with no person: 1 of 1 merged PRs",
      "  #1 +11 -2, 1 file | fix 1",
    ]);
    expect(out.slice(6, 8)).toEqual(["", "Inbox: 1 items, 0 new, 0 gone. Changed: no"]);
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({
      savedAt: NOW,
      keys: ["session#7"],
      digestAt: NOW,
    });
  });
});
