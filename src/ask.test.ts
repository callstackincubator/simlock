import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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
});
