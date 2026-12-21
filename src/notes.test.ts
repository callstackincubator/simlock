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
});
