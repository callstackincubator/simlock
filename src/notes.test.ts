import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, ".agents", "scripts", "notes.mjs");

const GOOD = [
  "---",
  "name: harness-fact",
  "description: What the harness does with a long list.",
  "date: 2026-12-05",
  "---",
  "",
  "The fact, with `docs/guide.md` as its evidence.",
  "",
].join("\n");

function checkout(notes: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "notes-repo-"));
  spawnSync("git", ["init", "-q", root]);
  for (const [file, text] of Object.entries({ "docs/guide.md": "# Guide\n", ...notes })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

function notes(root: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [SCRIPT, ...args, "--root", root], { encoding: "utf8" });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

function defects(note: string, file = ".agents/memory/harness-fact.md"): string[] {
  const run = notes(checkout({ [file]: note }), "--check");
  expect(run.code).toBe(run.err === "" ? 0 : 1);
  return run.err.split("\n").filter((line) => line !== "");
}

describe("notes.mjs", () => {
  it("lists at session start each note that has no paths, by file, date and description, and prints nothing when there is none", () => {
    const root = checkout({
      ".agents/memory/harness-fact.md": GOOD,
      ".agents/memory/boot.md": GOOD.replace("harness-fact", "boot").replace(
        "date: 2026-12-05",
        "date: 2026-12-01\npaths: docs/**",
      ),
    });

    expect(notes(root)).toEqual({
      code: 0,
      out:
        "Notes earlier sessions left under .agents/memory/, one fact each. Read a note's file when its line applies to your task:\n" +
        "- .agents/memory/harness-fact.md (2026-12-05): What the harness does with a long list.\n",
      err: "",
    });
    expect(notes(checkout({})).out).toBe("");
  });

  it.each([
    ["a good note", GOOD, []],
    ["no frontmatter", "The fact.\n", ["no frontmatter"]],
    [
      "another file's name",
      GOOD.replace("name: harness-fact", "name: other"),
      ["name `other` is not the file's, in lowercase words joined by hyphens"],
    ],
    [
      "a line of its own",
      GOOD.replace("date: 2026-12-05", "date: 2026-12-05\ntype: project"),
      ["a frontmatter line that is none of name, description, date, paths: `type`"],
    ],
    [
      "no description",
      GOOD.replace("description: What the harness does with a long list.\n", ""),
      ["no description"],
    ],
    [
      "a description of 200 characters",
      GOOD.replace("What the harness does with a long list.", "x".repeat(200)),
      [],
    ],
    [
      "a description of 201 characters",
      GOOD.replace("What the harness does with a long list.", "x".repeat(201)),
      ["a description of 201 characters"],
    ],
    ["a date in words", GOOD.replace("2026-12-05", "5 December"), ["no date as YYYY-MM-DD"]],
    ["no body", GOOD.replace(/The fact.*\n/, ""), ["no body"]],
    ["a body of 40 lines", GOOD + "line\n".repeat(39), []],
    ["a body of 41 lines", GOOD + "line\n".repeat(40), ["a body of 41 lines"]],
    [
      "a path that is gone",
      GOOD.replace("docs/guide.md", "docs/gone.md"),
      ["a path that does not exist: `docs/gone.md`"],
    ],
    [
      "paths that match a file",
      GOOD.replace("---\n\n", "paths: docs/*.md, **/guide.md\n---\n\n"),
      [],
    ],
    [
      "paths that match none",
      GOOD.replace("---\n\n", "paths: docs/*.ts, guide.md\n---\n\n"),
      [
        "a `paths` pattern that matches no file: `docs/*.ts`",
        "a `paths` pattern that matches no file: `guide.md`",
      ],
    ],
  ])("--check on %s says %j", (_, note, expected) => {
    expect(defects(note)).toEqual(
      expected.map((defect) => `notes: .agents/memory/harness-fact.md: ${defect}`),
    );
  });

  it("--check refuses a name that is not lowercase words joined by hyphens", () => {
    expect(
      defects(GOOD.replace("harness-fact", "Harness_Fact"), ".agents/memory/Harness_Fact.md"),
    ).toEqual([
      "notes: .agents/memory/Harness_Fact.md: name `Harness_Fact` is not the file's, in lowercase words joined by hyphens",
    ]);
  });

  it("--check refuses a session-start list over 3000 characters, and passes it once enough notes have paths", () => {
    const many = (paths: string) =>
      Object.fromEntries(
        Array.from({ length: 14 }, (_, n) => [
          `.agents/memory/fact-${n}.md`,
          GOOD.replace("harness-fact", `fact-${n}`)
            .replace("What the harness does with a long list.", "y".repeat(200))
            .replace("---\n\n", `${n < 4 ? paths : ""}---\n\n`),
        ]),
      );

    const over = notes(checkout(many("")), "--check");
    expect(over.code).toBe(1);
    expect(over.err).toMatch(
      /^notes: \.agents\/memory\/: the session-start list is 3\d{3} characters, over 3000; move a note to a stronger place or give it `paths`\n$/,
    );
    expect(notes(checkout(many("paths: docs/**\n")), "--check")).toEqual({
      code: 0,
      out: "",
      err: "",
    });
  });
});
