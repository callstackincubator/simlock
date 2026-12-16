import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");
const COMMIT = "a".repeat(40);

type File = { filename: string; status?: string; patch?: string };

function screen(files: File[], pull: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "screen-"));
  const world = join(dir, "world.json");
  writeFileSync(
    world,
    JSON.stringify({
      pull: {
        number: 7,
        state: "open",
        title: 'fix: boot **faster**\n## Answer "now"',
        additions: 12,
        deletions: 3,
        user: { login: "guest" },
        head: { sha: COMMIT, repo: { full_name: "guest/r" } },
        base: { repo: { full_name: "o/r" } },
        ...pull,
      },
      files: files.map((f) => ({ status: "modified", ...f })),
    }),
  );
  const out = spawnSync("node", [join(SCRIPTS, "screen-pr.mjs"), "7", "--world", world], {
    encoding: "utf8",
    env: { ...process.env, GH_REPO: "o/r" },
  });
  const [head, ask] = out.stdout.split("\n\n## Ask");
  return { lines: (head ?? "").trim().split("\n"), ask: `## Ask${ask ?? ""}`, dir };
}

const source = (patch: string): File => ({ filename: "src/core/boot.ts", patch });

describe("screen-pr.mjs", () => {
  it("calls a fork's PR plain when it touches only source that starts nothing, and careful with one flag per kind of file or added line that needs a read", () => {
    const quiet = "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = a + 1;\n-const c = spawn(x);";
    expect(screen([source(quiet)]).lines).toEqual([`screen: #7 ${COMMIT} plain — 1 files, +12 -3`]);

    const flagged: [File, string][] = [
      [
        { filename: "package.json", patch: quiet },
        "flag runs on install or on every command: package.json",
      ],
      [
        { filename: "scripts/build.mjs", patch: quiet },
        "flag runs on install or on every command: scripts/build.mjs",
      ],
      [
        { filename: "src/core/AGENTS.md", patch: quiet },
        "flag instructs agents: src/core/AGENTS.md",
      ],
      [
        { filename: ".claude/settings.json", patch: quiet },
        "flag instructs agents: .claude/settings.json",
      ],
      [{ filename: "assets/logo.png" }, "flag cannot be read as text: assets/logo.png"],
      [
        source("@@ -10,2 +10,3 @@\n keep\n+import { spawn } from 'node:child_process';\n keep"),
        "flag an added line starts a process: src/core/boot.ts:11",
      ],
      [
        source("@@ -1 +1,2 @@\n keep\n+await fetch('https://example.com/x');"),
        "flag an added line reaches the network: src/core/boot.ts:2",
      ],
      [
        source("@@ -1 +1,2 @@\n keep\n+const key = process.env.NPM_TOKEN;"),
        "flag an added line reads secrets or the home folder: src/core/boot.ts:2",
      ],
      [
        source("@@ -1 +1,2 @@\n keep\n+eval(text);"),
        "flag an added line evaluates text as code: src/core/boot.ts:2",
      ],
    ];
    for (const [file, flag] of flagged) {
      expect(screen([file]).lines, flag).toEqual([
        `screen: #7 ${COMMIT} careful — 1 files, +12 -3`,
        flag,
      ]);
    }
  });

  it("writes an Ask the form accepts, tied to the full commit, that recommends adopting only a plain PR and quotes the title on one line", () => {
    const plain = screen([source("@@ -1 +1,2 @@\n keep\n+const b = 2;")]);
    const careful = screen([{ filename: "lefthook.yml", patch: "@@ -1 +1,2 @@\n keep\n+x" }]);

    for (const { ask, dir } of [plain, careful]) {
      const file = join(dir, "ask.md");
      writeFileSync(file, ask);
      const lint = spawnSync("node", [join(SCRIPTS, "ask.mjs"), "lint", "--file", file], {
        encoding: "utf8",
      });
      expect(lint.stdout.trim()).toBe("ask: ok");
      expect(ask).toContain(`→ adopt ${COMMIT}\n`);
      expect(ask).toContain('titled "fix: boot   faster   ## Answer  now".');
    }
    expect(plain.ask).toContain("**Recommended:** A — once you have read the diff");
    expect(careful.ask).toContain("**Recommended:** C — read the flagged files");
    expect(careful.ask).toContain("runs on install or on every command (lefthook.yml)");
  });

  it("asks nothing about a PR whose branch is in this repository, or a closed one", () => {
    const inside = { head: { sha: COMMIT, repo: { full_name: "o/r" } } };
    expect(screen([source("")], inside).lines).toEqual([
      "screen: #7 inside — its branch is in this repository",
    ]);
    expect(screen([source("")], { state: "closed" }).lines).toEqual(["screen: #7 closed"]);
  });
});
