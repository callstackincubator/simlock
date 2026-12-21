import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "comment-lint.mjs",
);

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function repo(before: Record<string, string>, after: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "comment-lint-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
  git("init", "-q", "-b", "base");
  write(dir, { "README.md": "# Base\n", ...before });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "work");
  write(dir, after);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "head");
  return dir;
}

function lint(dir: string, ...args: string[]) {
  try {
    const stdout = execFileSync("node", [SCRIPT, "--base", "base", "--head", "HEAD", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== ""), stderr: "" };
  } catch (error) {
    const failed = error as { status: number; stdout: string; stderr: string };
    return {
      status: failed.status,
      lines: failed.stdout.split("\n").filter((l) => l !== ""),
      stderr: failed.stderr,
    };
  }
}

const REASON = 'a comment starts with "why:" or goes (architecture rule 17)';

describe("comment-lint.mjs", () => {
  it("accepts a why comment, a link, a script's usage header and a tool directive, and rejects a comment that says what", () => {
    const dir = repo(
      {},
      {
        "src/a.ts": [
          "// why: the API answers 304 for a file it has not re-read yet",
          "const a = 1;",
          "// see https://github.com/example/upstream/issues/12",
          "const b = 2;",
          "// Says what c is.",
          "const c = 3;",
          "// @ts-expect-error the fixture is wrong on purpose",
          "const d: number = 'x';",
          "",
        ].join("\n"),
        "scripts/run.mjs": [
          "#!/usr/bin/env node",
          "// `node scripts/run.mjs`: the usage header, allowed where it is.",
          "const run = 1;",
          "// Says what later is.",
          "const later = 2;",
          "",
        ].join("\n"),
      },
    );

    const result = lint(dir);

    expect(result.status).toBe(1);
    expect(result.lines).toEqual([`scripts/run.mjs:4: ${REASON}`, `src/a.ts:5: ${REASON}`]);
  });
});
