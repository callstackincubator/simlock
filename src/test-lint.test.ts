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
  "test-lint.mjs",
);

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function repo(before: Record<string, string>, after: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "test-lint-"));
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
  return run(dir, "--base", "base", "--head", "HEAD", ...args);
}

function run(dir: string, ...args: string[]) {
  try {
    const stdout = execFileSync("node", [SCRIPT, ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

const file = (...lines: string[]) => `${lines.join("\n")}\n`;
const SKIP =
  "never skip, focus or defer a test to get to green; fix it or delete it, and gate a live-device test on a SIMLOCK_ variable (testing 5)";

describe("test-lint.mjs", () => {
  it("judges only the lines the diff adds in the files given, and never a pattern inside a string or comment", () => {
    const dir = repo(
      { "src/a/old.test.ts": file("it.skip('old', () => {});") },
      {
        "src/a/old.test.ts": file(
          "it.skip('old', () => {});",
          "const fixture = \"it.only('x', () => {}); expect(e).toBeInstanceOf(Error);\";",
          "// it.only('commented out')",
          "const template = `${name} it.skip(`;",
        ),
        "src/a/other.test.ts": file("it.only('focused', () => {});"),
      },
    );

    expect(lint(dir, "src/a/old.test.ts")).toEqual({ status: 0, lines: [] });
    expect(lint(dir)).toEqual({ status: 1, lines: [`src/a/other.test.ts:1: ${SKIP}`] });
  });
});
