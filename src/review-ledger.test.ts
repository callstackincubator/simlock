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
  it.each([
    ["a file alone", "src/a.ts"],
    ["a line of 0", "src/a.ts:0"],
    ["a line before the file", "12:src/a.ts"],
    ["no path", undefined],
  ])("refuses a finding whose path is %s, naming the finding", (_, path) => {
    const finding = (id: string, at?: string) => ({
      id,
      role: "code",
      class: "testing 3",
      outcome: "fixed",
      round: "1",
      ...(at !== undefined && { path: at }),
    });

    const run = dryRun([finding("R1", "src/b.ts:4"), finding("R2", path)]);

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("review-ledger: finding R2 has path");
    expect(run.stderr).toContain("as `path:line`");
    expect(run.stdout).toBe("");
  });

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

  it("posts the findings as review-metrics.mjs wrote them back: a class with words after its rule is the rule plus a detail", () => {
    const finding = (id: string, name: string) => ({
      id,
      role: "code",
      class: name,
      outcome: "fixed",
      path: "src/a.ts:1",
      round: "1",
    });

    const run = dryRun([
      finding("R1", "testing 3: error path"),
      finding("R2", "testing 3 wiring untested"),
    ]);

    const block = /```json\n(.*)\n```/.exec(run.stdout)?.[1] ?? "{}";
    const posted = JSON.parse(block) as { findings?: { class: string; detail?: string }[] };
    expect(posted.findings?.map((f) => [f.class, f.detail])).toEqual([
      ["testing 3", "error path"],
      ["testing 3", "wiring untested"],
    ]);
    expect(run.stdout).toContain('Classes: {"testing 3":2}.');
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

  it("posts the ledger of a PR that closes no issue, and refuses an issue that is no number", () => {
    const finding = {
      id: "R1",
      role: "code",
      class: "testing 3",
      outcome: "fixed",
      round: "1",
      path: "src/a.ts:12",
    };

    const direct = dryRun([finding], []);
    const named = dryRun([finding], ["--issue", "none"]);

    expect(direct.stderr).not.toContain("usage:");
    expect(direct.stdout).toContain("## Review ledger");
    expect(direct.stdout).toContain("Code review: 1 blocking, 1 fixed, 0 notes.");
    expect(named.status).toBe(2);
    expect(named.stderr).toContain("usage: review-ledger.mjs <pr> [--issue <n>]");
    expect(named.stdout).toBe("");
  });
});
