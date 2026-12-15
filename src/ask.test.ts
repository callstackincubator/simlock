import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { bodyDefects } from "../.agents/scripts/body-rules.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts", "ask.mjs");
const NOW = "2026-12-15T10:00:00Z";

const GOOD = [
  "## Ask",
  "",
  "**What happened:** A fix for emulators that never boot is built and passes its tests,",
  "but it changes how long a lease waits before it gives up.",
  "",
  "**Question:** Should the wait grow from 60 to 120 seconds?",
  "",
  "- **A** — Grow it. Effect: slow machines get their emulator; a broken one fails a minute later.",
  "  Undo: one setting. → continue",
  "- **B** — Keep 60 seconds. Effect: the fix is dropped. Undo: reopen the issue. → close",
  "- **C** — Decide later. Effect: nothing changes. Undo: nothing to undo. → wait",
  "",
  "**Recommended:** A — the reports all come from slow machines.",
  "",
  "**If you say nothing:** the fix waits; nothing else is held.",
].join("\n");

type Comment = { id: number; body: string; createdAt: string };
const comment = (id: number, body: string, createdAt: string): Comment => ({ id, body, createdAt });
const item = (number: number, comments: Comment[], extra: Record<string, unknown> = {}) => ({
  number,
  title: `title of ${number}`,
  pr: false,
  author: "someone",
  createdAt: "2026-12-01T00:00:00Z",
  comments,
  ...extra,
});

function run(args: string[], files: Record<string, string> = {}, input = "") {
  const dir = mkdtempSync(join(tmpdir(), "ask-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const at = (arg: string) => (arg in files || arg === "state.json" ? join(dir, arg) : arg);
  const out = spawnSync("node", [SCRIPT, ...args.map(at)], { encoding: "utf8", input });
  return { said: `${out.status}: ${out.stdout.trim()}`, dir };
}

// why: a dry run prints the comment between its `would: comment` line and the next `would:` line.
const commentOf = (said: string) => said.split("\n").slice(1).join("\n").split("\nwould: ")[0];

const world = (items: unknown[]) => ({ "world.json": JSON.stringify({ now: NOW, items }) });

describe("ask.mjs", () => {
  it("accepts an Ask in the form, and names what is wrong with one that changes a single thing", () => {
    expect(run(["lint", "--file", "ask.md"], { "ask.md": GOOD }).said).toBe("0: ask: ok");

    const broken: [string, (ask: string) => string, string][] = [
      ["no heading", (a) => a.replace("## Ask", "## Question"), "B the first line is `## Ask`"],
      [
        "two questions",
        (a) => a.replace("120 seconds?", "120 seconds? Or to 90?"),
        "B Question is one question and ends with `?`",
      ],
      [
        "an option with no undo",
        (a) => a.replace("Undo: one setting.", ""),
        "B option A has no Undo:",
      ],
      [
        "an option that starts nothing known",
        (a) => a.replace("→ close", "→ merge it"),
        "B option B ends with → continue, → close, → wait or → adopt <full commit>",
      ],
      [
        "one option",
        (a) => a.replace(/^- \*\*[BC]\*\*.*\n/gm, ""),
        'B two to four options, lettered A, B, C, D in order; found "A"',
      ],
      [
        "a recommendation of no option",
        (a) => a.replace("**Recommended:** A", "**Recommended:** D"),
        "B Recommended names D, which is no option",
      ],
      [
        "nothing said about silence",
        (a) => a.replace(/\*\*If you say nothing:\*\*.*/, ""),
        "B **If you say nothing:** is missing or empty",
      ],
      [
        "a long account",
        (a) => a.replace("A fix", `${"word ".repeat(100)}A fix`),
        "B What happened is 125 words; at most 100",
      ],
    ];
    for (const [name, change, line] of broken) {
      const { said } = run(["lint", "--file", "ask.md"], { "ask.md": change(GOOD) });
      expect(said.split("\n").slice(0, -1), name).toEqual([`1: ${line}`]);
    }
  });

  it("posts a linted Ask with the label, in a comment the gh shim lets through, and refuses a second one while the first is unanswered", () => {
    const first = run(["post", "7", "--file", "ask.md", "--world", "world.json"], {
      "ask.md": GOOD,
      ...world([item(7, [])]),
    }).said;
    expect(first.startsWith("0: would: comment on #7:\n## Ask")).toBe(true);
    expect(first).toContain(
      "_Written by an agent._\nwould: --add-label needs-owner on #7\nasked: #7",
    );
    expect(bodyDefects(commentOf(first))).toEqual([]);

    const second = run(["post", "7", "--file", "ask.md", "--world", "world.json"], {
      "ask.md": GOOD,
      ...world([item(7, [comment(1, GOOD, "2026-12-14T10:00:00Z")])]),
    }).said;
    expect(second).toBe("1: ask: #7 has an Ask nobody answered. One question at a time: it waits.");
  });

  it("lists the open Asks oldest first with their own words, caps the list, and counts as new only what the last saved list did not show", () => {
    const files = world([
      item(9, [comment(3, GOOD, "2026-12-14T10:00:00Z")], { pr: true, author: "guest" }),
      item(7, [comment(1, GOOD, "2026-12-12T10:00:00Z")]),
      item(8, [
        comment(2, GOOD, "2026-12-11T10:00:00Z"),
        comment(4, "## Answer\n\n**A** — Grow it. → continue", "2026-12-13T10:00:00Z"),
      ]),
    ]);
    const args = ["list", "--world", "world.json", "--state", "state.json", "--save"];
    const first = run(args, files);
    expect(first.said.split("\n").filter((l) => /^(\d: Asks|\*\*\d)/.test(l))).toEqual([
      "0: Asks: 2 open, 2 shown, 2 new.",
      "**1. title of 7** (issue #7, asked 3 d ago) — new",
      "**2. title of 9** (PR by @guest #9, asked 1 d ago) — new",
    ]);
    expect(first.said).toContain(
      "Question: Should the wait grow from 60 to 120 seconds?\n" +
        "- **1A** — Grow it. Effect: slow machines get their emulator; a broken one fails a minute later. Undo: one setting.\n",
    );
    expect(first.said).toContain("Reply with a number and a letter");

    const state = readFileSync(join(first.dir, "state.json"), "utf8");
    const again = run(["list", "--world", "world.json", "--state", "state.json", "--max", "1"], {
      ...files,
      "state.json": state,
    }).said;
    expect(again.split("\n").filter((l) => /^(\d: Asks|\*\*\d)/.test(l))).toEqual([
      "0: Asks: 2 open, 1 shown, 0 new.",
      "**1. title of 7** (issue #7, asked 3 d ago)",
    ]);

    expect(run(["list", "--world", "world.json", "--state", "state.json"], world([])).said).toBe(
      "0: Asks: 0 open, 0 shown, 0 new.",
    );
  });

  it("names the items that wait on the maintainer and have no open Ask, and leaves out one just answered and one snoozed by its option, never by its note", () => {
    const answer = (then: string, at: string) =>
      comment(50, `## Answer\n\n**A** — x → ${then}`, at);
    const asked = comment(40, GOOD, "2026-12-01T10:00:00Z");
    const inbox = [
      "Inbox: 9 items, 0 new, 0 gone. Changed: no",
      "## decide",
      "+ #1 3d bug:new | read the report | never asked",
      "  #2 3d bug:blocked | clear the blocker | has an open ask",
      "  #3 3d bug:blocked | clear the blocker | snoozed two days ago",
      "  #4 3d bug:blocked | clear the blocker | snoozed eight days ago",
      "## prs",
      "  #5 1d PR | review it | answered an hour ago",
      "  #6 1d PR | review it | answered two days ago and waiting again",
      "  #10 2d PR | review it | taken up two days ago, with a note that mentions waiting",
      "## session",
      "  #7 2d request:new | sort it | a request",
      "  #8 2d feature:spec | finish the spec | a spec",
      "## run",
      "  #9 2d bug:ready | deliver | may start",
    ].join("\n");
    const files = world([
      item(1, []),
      item(2, [asked]),
      item(3, [asked, answer("wait", "2026-12-13T10:00:00Z")]),
      item(4, [asked, answer("wait", "2026-12-07T10:00:00Z")]),
      item(5, [asked, answer("continue", "2026-12-15T09:00:00Z")]),
      item(6, [asked, answer("continue", "2026-12-13T10:00:00Z")]),
      item(7, []),
      item(8, []),
      item(9, []),
      item(10, [
        asked,
        comment(51, "## Answer\n\n**A** — x → continue\n\n> not → wait", "2026-12-13T10:00:00Z"),
      ]),
    ]);

    expect(run(["missing", "--world", "world.json", "--max", "9"], files, inbox).said).toBe(
      "0: write: #1 #4 #6 #10 #7",
    );
    expect(run(["missing", "--world", "world.json", "--max", "2"], files, inbox).said).toBe(
      "0: write: #1 #4",
    );
    expect(run(["missing", "--world", "world.json"], files, "Inbox: 0 items").said).toBe(
      "0: write: none",
    );
  });

  it("records an answer by its number in the last list or by issue, or the recommended option on go even when the recommendation starts on the next line, removes the label, closes on a close option, says what the answer starts, and writes a comment the gh shim lets through", () => {
    const files = {
      ...world([
        item(7, [comment(1, GOOD, "2026-12-12T10:00:00Z")]),
        item(9, [comment(3, GOOD, "2026-12-14T10:00:00Z")], { pr: true }),
        item(8, []),
      ]),
      "state.json": JSON.stringify({
        shown: [
          { number: 7, ask: 1 },
          { number: 9, ask: 3 },
        ],
        seen: [1, 3],
      }),
    };
    const answer = (...args: string[]) =>
      run(["answer", ...args, "--world", "world.json", "--state", "state.json"], files).said;

    const first = answer("1", "A", "--note", "but cap it at 120");
    expect(bodyDefects(commentOf(first))).toEqual([]);
    expect(first).toBe(
      [
        "0: would: comment on #7:",
        "## Answer",
        "",
        "**A** — Grow it. Effect: slow machines get their emulator; a broken one fails a minute later. Undo: one setting. → continue",
        "",
        "> but cap it at 120",
        "",
        "_The maintainer's answer, relayed by an agent._",
        "would: --remove-label needs-owner on #7",
        "then: continue #7",
      ].join("\n"),
    );
    const closed = answer("#9", "B").split("\n");
    expect(closed.slice(-3)).toEqual([
      "would: --remove-label needs-owner on #9",
      "would: close #9",
      "then: close #9",
    ]);
    expect(answer("#9", "go").split("\n").slice(-1)).toEqual(["then: continue #9"]);
    const wrapped = GOOD.replace("**Recommended:** A — the", "**Recommended:**\nB — the");
    expect(
      run(
        ["answer", "#7", "go", "--world", "world.json", "--state", "state.json"],
        world([item(7, [comment(1, wrapped, "2026-12-12T10:00:00Z")])]),
      )
        .said.split("\n")
        .slice(-2),
    ).toEqual(["would: close #7", "then: close #7"]);
    expect(
      answer("all", "go")
        .split("\n")
        .filter((l) => l.startsWith("then:")),
    ).toEqual(["then: continue #7", "then: continue #9"]);
    expect(answer("3", "A")).toBe("1: ask: no Ask numbered 3 in the last list. Name it as #<n>.");
    expect(answer("#8", "A")).toBe("1: ask: #8 has no open Ask: it was answered, or never asked.");
    expect(answer("1", "D")).toBe("1: ask: the Ask on #7 has no option D.");
  });

  it("counts the week's Asks: how many were answered, how many as recommended, the median hours to an answer over an even number of them, and what each answer's option started, an Ask a newer one replaced counted nowhere; and refuses a window that is not 1 to 365 days", () => {
    const ask = (id: number, at: string) => comment(id, GOOD, at);
    const answered = (id: number, letter: string, then: string, at: string) =>
      comment(id, `## Answer\n\n**${letter}** — x → ${then}`, at);
    const files = world([
      item(1, [
        ask(1, "2026-12-14T08:00:00Z"),
        answered(2, "A", "continue", "2026-12-14T10:00:00Z"),
      ]),
      item(2, [ask(3, "2026-12-13T08:00:00Z"), answered(4, "B", "close", "2026-12-13T18:00:00Z")]),
      item(3, [ask(5, "2026-12-12T08:00:00Z"), answered(6, "C", "wait", "2026-12-13T08:00:00Z")]),
      item(6, [
        ask(10, "2026-12-11T08:00:00Z"),
        comment(11, "## Answer\n\n**B** — x → close\n\n> not → wait", "2026-12-12T12:00:00Z"),
      ]),
      item(4, [ask(7, "2026-12-14T09:00:00Z")]),
      item(7, [
        ask(12, "2026-12-14T07:00:00Z"),
        ask(13, "2026-12-14T07:00:01Z"),
        answered(14, "A", "continue", "2026-12-14T09:00:01Z"),
      ]),
      item(5, [
        ask(8, "2026-12-01T08:00:00Z"),
        answered(9, "A", "continue", "2026-12-14T10:00:00Z"),
      ]),
    ]);

    expect(run(["counts", "--world", "world.json"], files).said).toBe(
      "0: Asks, last 7 days: 6 asked, 5 answered (2 as recommended), 1 open. Median 10 h to an answer.\n" +
        "Answers started: continue 2, close 2, wait 1, adopt 0.",
    );
    expect(run(["counts", "--world", "world.json", "--days", "1"], world([])).said).toBe(
      "0: Asks, last 1 days: 0 asked, 0 answered (0 as recommended), 0 open.\n" +
        "Answers started: continue 0, close 0, wait 0, adopt 0.",
    );
    for (const days of ["soon", "0", "1.5", "1e20"]) {
      expect(run(["counts", "--world", "world.json", "--days", days], files).said, days).toBe(
        "2: ",
      );
    }
  });
});
