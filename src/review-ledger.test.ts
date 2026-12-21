import { execFileSync, spawnSync } from "node:child_process";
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
  "review-ledger.mjs",
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

// why: a clone whose origin holds PR 7's head, and the dry run of the script there.
function dryRun(findings: object[], issue: string[] = ["--issue", "5"], rejected = "") {
  const root = mkdtempSync(join(tmpdir(), "review-ledger-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(origin);
  mkdirSync(work);
  mkdirSync(join(root, "config"));
  git(origin, "init", "-q", "--bare");
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", origin);
  git(work, "commit", "-q", "--allow-empty", "-m", "head");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", `${head}:refs/pull/7/head`);
  const file = join(root, "findings.json");
  writeFileSync(file, JSON.stringify({ findings }));
  const lines = join(root, "rejected.txt");
  writeFileSync(lines, rejected);
  return spawnSync(
    process.execPath,
    [
      SCRIPT,
      "7",
      ...issue,
      "--findings",
      file,
      "--round",
      `1:${head}`,
      "--rejected",
      lines,
      "--dry-run",
    ],
    {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "config"), GH_REPO: "o/r" },
    },
  );
}

describe("review-ledger.mjs", () => {
  it("posts findings at a line or a range of lines", () => {
    const finding = (id: string, at: string) => ({
      id,
      role: "code",
      class: "testing 3",
      outcome: "fixed",
      round: "1",
      path: at,
    });

    const run = dryRun([finding("R1", "src/a.ts:12"), finding("R2", "docs/x.md:3-9")]);

    expect(run.stderr).not.toContain("has path");
    expect(run.stdout).toContain("## Review ledger");
  });

  it("posts no local path of the findings, their classes or the Rejected lines: each is cut to its file name", () => {
    const finding = {
      id: "R1",
      role: "code",
      class: "reads /Users/jane/wt/b.ts",
      outcome: "fixed",
      round: "1",
      path: "/Users/jane/wt/a.ts:12",
      evidence: "log C:\\Users\\jane\\lane.log",
    };

    const run = dryRun(
      [finding],
      [],
      "- code: /home/jane/wt/c.ts:3 leaks [incorrect] — it is freed\n",
    );

    expect(run.stdout).toContain('Classes: {"reads b.ts":1}');
    expect(run.stdout).toContain("- code: c.ts:3 leaks [incorrect]");
    expect(run.stdout).toContain('"path":"a.ts:12","evidence":"log lane.log"');
    expect(run.stdout).not.toContain("jane");
  });
});
