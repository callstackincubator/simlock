import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeGh } from "./test-support/fake-gh.js";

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

function listed(issues: unknown[], runnable = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inbox-"));
  const input = join(dir, "world.json");
  writeFileSync(input, JSON.stringify({ now: NOW, me: "maintainer", issues, runnable }));
  const args = [SCRIPT, "--input", input, "--state", join(dir, "state.json")];
  return spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" }).stdout;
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

  it("lists a decision delivery took until its issue has been quiet for a week, and no longer", () => {
    const decided = (number: number, updatedAt: string) =>
      issue(number, ["bug:ready"], { state: "closed", pending: 1, updatedAt });

    expect(
      sections([decided(1, "2026-11-11T12:00:01Z"), decided(2, "2026-11-11T12:00:00Z")]),
    ).toEqual(["decisions#1"]);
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
        "  #7 2d request:new | route-work, or close it | title 7",
        "+ #8 2d feature:spec | spec-session to finish the spec | title 8",
        "",
        "Gone: sort#8",
      ].join("\n"),
    );
  });

  it("lists a claimed issue as stalled once it and its open PR were quiet for 3 hours with no handoff newer than the claim", () => {
    const claimed = (updatedAt: string, extra = {}) => ({
      assignees: ["agent"],
      updatedAt,
      ...extra,
    });
    const draft = (head: string, updatedAt: string, body = "") => ({
      author: "agent",
      pr: { draft: true, head, updatedAt, body },
    });

    const text = listed([
      issue(1, ["task:ready"], claimed("2026-11-18T08:00:00Z")),
      issue(2, ["task:ready"], claimed("2026-11-18T09:00:01Z")),
      issue(3, ["task:ready"], claimed("2026-11-18T08:00:00Z")),
      issue(30, [], draft("task/3", "2026-11-18T11:00:00Z")),
      issue(4, ["request:new", "fast-track"], claimed("2026-11-18T08:00:00Z")),
      issue(40, [], draft("fix/x", "2026-11-18T11:00:00Z", "Closes #4")),
      issue(
        5,
        ["bug:ready"],
        claimed("2026-11-18T08:00:00Z", {
          claimedAt: "2026-11-18T06:00:00Z",
          handoffAt: "2026-11-18T07:00:00Z",
        }),
      ),
      issue(
        6,
        ["bug:ready"],
        claimed("2026-11-18T08:00:00Z", {
          claimedAt: "2026-11-18T06:00:00Z",
          handoffAt: "2026-11-18T05:00:00Z",
        }),
      ),
      issue(7, ["bug:ready"], { updatedAt: "2026-11-18T08:00:00Z" }),
      issue(8, ["bug:ready"], claimed("2026-11-18T06:00:00Z")),
      issue(80, [], draft("bug/8", "2026-11-18T08:30:00Z")),
      issue(9, ["task:ready"], claimed("2026-11-18T09:00:00Z")),
    ]);

    expect(text).toBe(
      [
        "Inbox: 5 items, 0 new, 0 gone. Changed: no",
        "",
        "## stalled",
        "  #1 2d task:ready quiet 4h | restart: start #1 | title 1",
        "  #6 2d bug:ready quiet 4h | restart: start #6 | title 6",
        "  #8 2d bug:ready quiet 3h | restart: start #8 | title 8",
        "  #9 2d task:ready quiet 3h | restart: start #9 | title 9",
        "",
        "## run",
        "  #7 2d bug:ready | deliver | title 7",
        "",
      ].join("\n"),
    );
  });

  it("starts the action of a queued issue under run with `queued: `, and lists the queued ones first, oldest first", () => {
    const queued = ["bug:ready", "queued"];

    const text = listed(
      [
        issue(11, ["bug:ready"], { createdAt: "2026-11-10T12:00:00Z" }),
        issue(12, queued, { createdAt: "2026-11-17T12:00:00Z" }),
        issue(13, ["request:new", "fast-track", "queued"]),
        issue(14, ["request:new", "queued"]),
        issue(15, ["feature:planned", "queued"], { createdAt: "2026-11-14T12:00:00Z" }),
      ],
      { 15: [20] },
    );

    expect(text).toBe(
      [
        "Inbox: 5 items, 0 new, 0 gone. Changed: no",
        "",
        "## session",
        "  #14 2d request:new | route-work, or close it | title 14",
        "",
        "## run",
        "  #15 4d feature:planned | queued: deliver (runnable: #20) | title 15",
        "  #13 2d request:new | queued: make-change | title 13",
        "  #12 1d bug:ready | queued: deliver | title 12",
        "  #11 8d bug:ready | deliver | title 11",
        "",
      ].join("\n"),
    );
  });

  // why: the case starts the script and a fake gh several times over, once per issue it reads;
  // under a loaded suite run that passes the lane's 20 s.
  it("reads from GitHub when a quiet claimed issue's newest handoff was posted and when it was last assigned", () => {
    const open = (number: number, comments: number) => ({
      number,
      title: `t${number}`,
      state: "open",
      labels: [{ name: "bug:ready" }],
      assignees: [{ login: "agent" }],
      user: { login: "ann" },
      created_at: TWO_DAYS_AGO,
      updated_at: NOW,
      comments,
      body: "",
    });
    const handoff = (created_at: string) => [
      { created_at: TWO_DAYS_AGO, body: "a note" },
      { created_at, body: "## Handoff\n\n**Done:** a" },
    ];
    const assigned = (created_at: string) => [
      { event: "assigned", created_at: TWO_DAYS_AGO },
      { event: "assigned", created_at },
      { event: "labeled", created_at: NOW },
    ];
    const gh = fakeGh({
      "repos/o/r/pulls?state=open": [],
      "repos/o/r/issues?state=open": [open(5, 2), open(6, 2), open(7, 0)],
      "repos/o/r/issues/5/comments": handoff("2026-11-17T08:00:00Z"),
      "repos/o/r/issues/5/events": assigned("2026-11-17T09:00:00Z"),
      "repos/o/r/issues/6/comments": handoff("2026-11-17T10:00:00Z"),
      "repos/o/r/issues/6/events": assigned("2026-11-17T09:00:00Z"),
      'search/issues?q=repo:o/r is:issue "pending the maintainer"': { items: [] },
      user: { login: "maintainer" },
    });

    const out = spawnSync(
      process.execPath,
      [SCRIPT, "--state", join(mkdtempSync(join(tmpdir(), "inbox-")), "s.json")],
      { cwd: ROOT, encoding: "utf8", env: gh.env },
    );

    expect(out.stderr).toBe("");
    expect(out.stdout.split("\n").slice(2)).toEqual([
      "## stalled",
      expect.stringMatching(/^ {2}#5 \d+d bug:ready quiet \d+h \| restart: start #5 \| t5$/),
      expect.stringMatching(/^ {2}#7 \d+d bug:ready quiet \d+h \| restart: start #7 \| t7$/),
      "",
    ]);
  }, 30_000);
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
    "- Fix tried: yes",
    "- One component: yes",
    "- Nothing public broken: yes",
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

const SINCE = "2026-11-17T08:00:00Z";
const WORKFLOW_RUNS = (id: number) => `repos/o/r/actions/workflows/${id}/runs`;
const PUSH_RUNS = "branch=main&event=push";
const finishedRun = (sha: string, name: string, conclusion: string, created_at: string) => ({
  head_sha: sha,
  display_title: `commit ${sha}`,
  name,
  conclusion,
  created_at,
});
const cancelled = (name: string, n: number) =>
  Array.from({ length: n }, () =>
    finishedRun("0000000", name, "cancelled", "2026-11-16T00:00:00Z"),
  );

function liveDigest(workflows: unknown[], runs: Record<string, unknown>) {
  const since = SINCE;
  const gh = fakeGh({
    "repos/o/r/pulls?state=open": [],
    "repos/o/r/issues?state=open": [
      {
        number: 3,
        title: "t3",
        state: "open",
        labels: [{ name: "bug:blocked" }],
        assignees: [],
        user: { login: "ann" },
        created_at: TWO_DAYS_AGO,
        comments: 1,
        body: "",
      },
      {
        number: 4,
        title: "t4",
        state: "open",
        labels: [{ name: "bug:new" }],
        assignees: [],
        user: { login: "ann" },
        created_at: TWO_DAYS_AGO,
        comments: 2,
        body: "",
      },
    ],
    "repos/o/r/issues/4/comments": [
      { body: REPORT("no — the first report") },
      { body: `Supersedes the report above.\n\n${REPORT("no — the second report")}` },
    ],
    "repos/o/r/issues/3/comments": [
      {
        body: "## Handoff\n\n**Done:** a\n\n**Not done:** b\n\n**Findings:** c\n\n**Blocked on:** a phone",
      },
    ],
    'search/issues?q=repo:o/r is:issue "pending the maintainer"': { items: [] },
    [`search/issues?q=repo:o/r is:pr is:merged merged:>=${since}`]: { items: [{ number: 8 }] },
    "repos/o/r/pulls/8": {
      number: 8,
      title: "fix 8",
      additions: 5,
      deletions: 1,
      changed_files: 2,
      body: `x${FOOTER}`,
    },
    "repos/o/r/issues/8/comments": [{ user: { type: "Bot" }, body: "Walkthrough" }],
    "repos/o/r/pulls/8/reviews": [],
    [`repos/o/r/issues/comments?since=${since}`]: [
      {
        created_at: "2026-11-17T09:00:00Z",
        issue_url: "https://api.github.com/repos/o/r/issues/8",
        body: "## Decision taken\n\n**Question:** a?\n\n**Taken:** b.",
      },
      {
        created_at: "2026-11-16T09:00:00Z",
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        body: "## Decision taken\n\n**Question:** old?",
      },
    ],
    [`repos/o/r/actions/runs?branch=main&created=>=${since}&event=push`]: {
      workflow_runs: [
        {
          id: 70,
          head_sha: "abcdef12",
          display_title: "fix 8",
          name: "CI",
          conclusion: "failure",
          created_at: "2026-11-17T09:30:00Z",
        },
      ],
    },
    "repos/o/r/actions/runs/70/jobs": {
      jobs: [
        { name: "E2E (1/3)", conclusion: "failure" },
        { name: "Quality", conclusion: "failure" },
        { name: "Unit tests", conclusion: "success" },
      ],
    },
    user: { login: "maintainer" },
    "repos/o/r/actions/workflows": { workflows },
    ...runs,
  });
  const out = spawnSync(
    process.execPath,
    [
      SCRIPT,
      "--digest",
      "--since",
      since,
      "--state",
      join(mkdtempSync(join(tmpdir(), "inbox-")), "s.json"),
    ],
    { cwd: ROOT, encoding: "utf8", env: gh.env },
  );
  return { stderr: out.stderr, lines: (out.stdout.split("\n\n")[0] ?? "").split("\n").slice(1) };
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

  it("gives each held item its reason and its one action, from each form a writer uses", () => {
    const mine = { author: "maintainer" };
    const handoff = (blocked: string) =>
      `## Handoff\n\n**Done:** a\n\n**Not done:** b\n\n**Findings:** c\n\n${blocked}${FOOTER}`;
    const status = (line: string) => ({
      ...mine,
      pr: {
        draft: false,
        head: "task/8",
        updatedAt: NOW,
        body: `## Why\n\nx\n\n### Status\n${line}\n`,
      },
    });
    const superseded = `Supersedes the report above.\n\n${REPORT("no — the new one")}`;

    const lines = digest({
      issues: [
        issue(1, ["bug:new"], { triaged: true, report: REPORT("no — two fixes fit") }),
        issue(2, ["bug:new"], { triaged: true, report: REPORT("yes") }),
        issue(3, ["task:blocked"], { handoff: handoff("**Blocked on:** an iPhone on USB") }),
        issue(4, ["bug:blocked"], { handoff: handoff("### Blocked on\n\nthe maintainer picks A") }),
        issue(5, ["bug:blocked"], { handoff: handoff("- **Blocked on:** a quiet machine") }),
        issue(6, ["bug:blocked"], { handoff: handoff("Blocked on: disk") }),
        issue(7, ["bug:blocked"], { handoff: `## Handoff\n\nDone: all of it${FOOTER}` }),
        issue(8, ["bug:blocked"], {
          handoff: handoff("**Blocked on**\n- the maintainer picks A or B"),
        }),
        issue(14, ["bug:blocked"], { handoff: handoff("**Blocked on:**") }),
        issue(15, ["bug:blocked"], {
          handoff: `## Handoff\n\n**Blocked on:** a phone\n\n**Done:** a\n\n**Findings:** c${FOOTER}`,
        }),
        issue(16, ["bug:blocked"], {
          handoff: handoff("**Blocked on:** the gate\n\n```\nheld: 300 lines\n```"),
        }),
        issue(9, ["bug:blocked"]),
        issue(10, ["bug:new"], { triaged: true, report: superseded }),
        issue(11, ["bug:new"], { triaged: true, report: `## Reproduction\n\nx${FOOTER}` }),
        issue(12, ["bug:new"], { triaged: true, report: null }),
        issue(13, ["refactor:new"]),
        issue(
          20,
          [],
          status(
            "Implement: done (5/5 green)  Review: passed  Hardware: n/a  Gate: held, 300 lines",
          ),
        ),
        issue(21, [], status("- **Gate:** waiting for the stack")),
        issue(22, [], status("Implement: done")),
        issue(25, [], status("Gate: not run")),
        issue(26, [], {
          ...mine,
          pr: {
            draft: false,
            head: "task/26",
            updatedAt: NOW,
            body: "## Why\n\nThe `Gate:` part moved.\n\n### Status\nImplement: done  Gate: held, 9 files\n",
          },
        }),
        issue(23, [], {
          ...mine,
          pr: { draft: false, head: "bug/23", updatedAt: NOW, body: null },
        }),
        issue(24, [], pr(false, "fix/x")),
      ],
    });

    expect(lines.slice(2, 26)).toEqual([
      "Held: 23",
      "  #1 bug:new | One fix: no — two fixes fit | read the triage report: add bug:ready, or reply",
      "  #2 bug:new | every Fast track line is yes; the entry check did not run | read the triage report: add bug:ready, or reply",
      "  #3 task:blocked | Blocked on: an iPhone on USB | read the handoff, clear the blocker",
      "  #4 bug:blocked | Blocked on: the maintainer picks A | read the handoff, clear the blocker",
      "  #5 bug:blocked | Blocked on: a quiet machine | read the handoff, clear the blocker",
      "  #6 bug:blocked | Blocked on: disk | read the handoff, clear the blocker",
      "  #7 bug:blocked | the newest handoff has no Blocked on part | read the handoff, clear the blocker",
      "  #8 bug:blocked | Blocked on: the maintainer picks A or B | read the handoff, clear the blocker",
      "  #9 bug:blocked | no handoff found | read the handoff, clear the blocker",
      "  #10 bug:new | One fix: no — the new one | read the triage report: add bug:ready, or reply",
      "  #11 bug:new | the triage report has no Fast track lines | read the triage report: add bug:ready, or reply",
      "  #12 bug:new | no triage report found | read the triage report: add bug:ready, or reply",
      "  #13 refactor:new | proposed | set refactor:ready, or close it",
      "  #14 bug:blocked | the newest handoff's Blocked on part is empty | read the handoff, clear the blocker",
      "  #15 bug:blocked | Blocked on: a phone | read the handoff, clear the blocker",
      "  #16 bug:blocked | Blocked on: the gate | read the handoff, clear the blocker",
      "  #20 yours | Gate: held, 300 lines | ready, not merged: merge it, or read why the gate held it",
      "  #21 yours | Gate: waiting for the stack | ready, not merged: merge it, or read why the gate held it",
      "  #22 yours | its Status has no Gate part | ready, not merged: merge it, or read why the gate held it",
      "  #23 yours | no PR body found | ready, not merged: merge it, or read why the gate held it",
      "  #24 @reporter | opened by @reporter | review it",
      "  #25 yours | Gate: not run | ready, not merged: merge it, or read why the gate held it",
      "  #26 yours | Gate: held, 9 files | ready, not merged: merge it, or read why the gate held it",
    ]);
  });

  it("lists a ready PR whose bug carries fast-track-review as one the maintainer merges", () => {
    const items = inboxItems({
      now: NOW,
      me: "maintainer",
      issues: [
        issue(5, ["bug:blocked", "fast-track", "fast-track-review"]),
        issue(6, ["bug:blocked", "fast-track"]),
        issue(30, [], { author: "maintainer", ...pr(false, "bug/5") }),
        issue(31, [], { author: "maintainer", ...pr(true, "bug/5") }),
        issue(32, [], { author: "maintainer", ...pr(false, "bug/6") }),
      ],
    });

    expect(
      items
        .filter((i: { section: string }) => i.section === "prs")
        .map((i: { number: number; reason: string }) => `${i.number}: ${i.reason}`),
    ).toEqual(["30: outsider's bug: you merge", "32: no PR body found"]);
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

  it("calls main red while the newest finished run of any workflow failed, whenever it ran", () => {
    const state = (main: unknown[], newest: unknown[] = []) => digest({ main, newest })[4];
    const failed = run("aaaaaaa1", "CI", "failure", "2026-11-17T10:00:00Z", ["E2E (2/3)"]);
    const passedLater = run("bbbbbbb2", "CI", "success", "2026-11-17T11:00:00Z");
    const website = run("ccccccc3", "Website", "failure", "2026-11-17T09:00:00Z");

    expect(state([failed, passedLater])).toBe(
      "Red main: 1 of 2 runs on main pushes failed; main is green now",
    );
    expect(state([passedLater, failed, run("d", "CI", "cancelled", "2026-11-17T12:00:00Z")])).toBe(
      "Red main: 1 of 2 runs on main pushes failed; main is green now",
    );
    expect(state([failed, passedLater, website])).toBe(
      "Red main: 2 of 3 runs on main pushes failed; main is red now (Website at ccccccc)",
    );
    expect(state([], [run("eeeeeee5", "CI", "failure", "2026-11-10T09:00:00Z")])).toBe(
      "Red main: 0 of 0 runs on main pushes failed; main is red now (CI at eeeeeee)",
    );
    expect(state([passedLater], [{ ...run("", "Website", "", ""), conclusion: null }])).toBe(
      "Red main: 0 of 1 runs on main pushes failed; main is green now but for Website: no finished push run of it was read",
    );
    expect(
      state(
        [{ ...run("fffffff6", "CI", "", "2026-11-17T13:00:00Z"), conclusion: null }],
        [passedLater],
      ),
    ).toBe("Red main: 0 of 0 runs on main pushes failed; main is green now");
    expect(state([], [{ ...run("", "Website", "", ""), conclusion: null }])).toBe(
      "Red main: 0 of 0 runs on main pushes failed; main's state is unknown: no finished run on main was read",
    );
    expect(state([])).toBe(
      "Red main: 0 of 0 runs on main pushes failed; main's state is unknown: no finished run on main was read",
    );
    expect(digest({ main: [failed] }).slice(5)).toEqual([
      "  aaaaaaa CI: E2E (2/3) | commit aaaaaaa1",
    ]);
  });

  it("prints the digest above the list, and a plain --save keeps the time of the last --digest --save", () => {
    const dir = mkdtempSync(join(tmpdir(), "inbox-"));
    const state = join(dir, "state.json");
    const script = (now: string, ...args: string[]) => {
      const input = join(dir, `${now.slice(0, 13)}.json`);
      const world = {
        now,
        since: TWO_DAYS_AGO,
        me: "maintainer",
        issues: [issue(7, ["request:new"])],
        merged: [merged(1)],
      };
      writeFileSync(input, JSON.stringify(world));
      return spawnSync(process.execPath, [SCRIPT, "--input", input, "--state", state, ...args], {
        cwd: ROOT,
        encoding: "utf8",
      }).stdout.split("\n");
    };

    const out = script(NOW, "--digest", "--save");
    script("2026-11-18T13:00:00Z", "--save");

    expect(out.slice(0, 3)).toEqual([
      "Digest, 2026-11-16 12:00 UTC to 2026-11-18 12:00 UTC",
      "Merged with no person: 1 of 1 merged PRs",
      "  #1 +11 -2, 1 file | fix 1",
    ]);
    expect(out.slice(6, 8)).toEqual(["", "Inbox: 1 items, 0 new, 0 gone. Changed: no"]);
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({
      savedAt: "2026-11-18T13:00:00Z",
      keys: ["session#7"],
      digestAt: NOW,
    });
  });

  it("reads the digest from GitHub: merged PRs with their notes, the decisions, the runs on main and their failed jobs, and each active workflow's newest finished push run", () => {
    const { stderr, lines } = liveDigest(
      [
        { id: 1, name: "CI", state: "active" },
        { id: 2, name: "Labels", state: "active" },
        { id: 3, name: "Issue state", state: "active" },
        { id: 4, name: "Release", state: "disabled_manually" },
      ],
      {
        [`${WORKFLOW_RUNS(1)}?${PUSH_RUNS}&page=1&status=completed`]: {
          workflow_runs: [finishedRun("9999999a", "CI", "success", "2026-11-17T10:00:00Z")],
        },
        [`${WORKFLOW_RUNS(2)}?${PUSH_RUNS}&page=1&status=completed`]: {
          workflow_runs: cancelled("Labels", 20),
        },
        [`${WORKFLOW_RUNS(2)}?${PUSH_RUNS}&page=2&status=completed`]: {
          workflow_runs: [finishedRun("1111111b", "Labels", "failure", "2026-10-01T10:00:00Z")],
        },
        [`${WORKFLOW_RUNS(3)}?${PUSH_RUNS}&page=1&status=completed`]: { workflow_runs: [] },
      },
    );

    expect(stderr).toBe("");
    expect(lines).toEqual([
      "Merged with no person: 1 of 1 merged PRs",
      "  #8 +5 -1, 2 files | fix 8",
      "Held: 2",
      "  #3 bug:blocked | Blocked on: a phone | read the handoff, clear the blocker",
      "  #4 bug:new | One fix: no — the second report | read the triage report: add bug:ready, or reply",
      "Decisions taken: 1 new, 0 issues mark one pending",
      "  #8 | a? → b. | confirm or reverse",
      "Red main: 1 of 1 runs on main pushes failed; main is red now (Labels at 1111111)",
      "  abcdef1 CI: E2E (1/3) | fix 8",
    ]);
  }, 30_000);

  it("names a workflow none of whose last 60 push runs finished, or whose runs ran out before one did, and leaves out one that never ran on a push", () => {
    const pages = (id: number, name: string, sizes: number[]) =>
      Object.fromEntries(
        sizes.map((n, at) => [
          `${WORKFLOW_RUNS(id)}?${PUSH_RUNS}&page=${at + 1}&status=completed`,
          { workflow_runs: cancelled(name, n) },
        ]),
      );
    const { stderr, lines } = liveDigest(
      [
        { id: 1, name: "CI", state: "active" },
        { id: 3, name: "Issue state", state: "active" },
        { id: 5, name: "Website", state: "active" },
        { id: 6, name: "Docs", state: "active" },
        { id: 7, name: "Pages", state: "active" },
      ],
      {
        [`${WORKFLOW_RUNS(1)}?${PUSH_RUNS}&page=1&status=completed`]: {
          workflow_runs: [finishedRun("9999999a", "CI", "success", "2026-11-17T10:00:00Z")],
        },
        [`${WORKFLOW_RUNS(3)}?${PUSH_RUNS}&page=1&status=completed`]: { workflow_runs: [] },
        ...pages(5, "Website", [20, 20, 20]),
        ...pages(6, "Docs", [20, 3]),
        ...pages(7, "Pages", [20, 20]),
        [`${WORKFLOW_RUNS(7)}?${PUSH_RUNS}&page=3&status=completed`]: {
          workflow_runs: [finishedRun("7777777c", "Pages", "success", "2026-10-01T10:00:00Z")],
        },
      },
    );

    expect(stderr).toBe("");
    expect(lines.at(-2)).toBe(
      "Red main: 1 of 1 runs on main pushes failed; main is green now but for Website, Docs: no finished push run of it was read",
    );
  }, 30_000);
});
