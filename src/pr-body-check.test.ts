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
  "pr-body-check.mjs",
);

const COUNTS =
  "Spec review: 1 blocking, 1 fixed, 0 notes. Code review: skipped. Claims review: 2 blocking, 1 fixed, 1 note.";
const FOOTER = "*Written by an agent.*";

function check(body: string, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "pr-body-")), "body.md");
  writeFileSync(file, body);
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "--body-file", file, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

const valid = [
  "Closes #12",
  "",
  "### Status",
  "Implement: done",
  "",
  "- [x] a Done when line",
  "",
  "## Assumptions",
  "",
  "none",
  "",
  "## Review",
  "",
  COUNTS,
  "Rounds: 1. Tokens: 3.2M.",
  "Assessment: complete",
  "",
  "Rejected:",
  "",
  "- claims: a claim — the doc is right",
  "",
  FOOTER,
  "",
].join("\n");

// why: a case starts the script and git many times; its longest takes 10 s alone on a Windows PC
// and more than 20 s under a full run there, where it is 1 s elsewhere.
describe("pr-body-check.mjs", { timeout: 60_000 }, () => {
  const quality = {
    acceptance: "10000000-0000-4000-8000-000000000001",
    discovery: "10000000-0000-4000-8000-000000000002",
    docs: "10000000-0000-4000-8000-000000000003",
    owed: "gate",
  };

  it("requires integration on a routed feature merge target even when every task passed", () => {
    const head = "a".repeat(40);
    const candidate = (integration: string | null) =>
      valid.replace(
        "Implement: done",
        `State: ${JSON.stringify({ commit: head, quality: { ...quality, head, plan: "10000000-0000-4000-8000-000000000004", feature: 15, integration } })}`,
      );
    expect(check(candidate(null), "--head", head).status).toBe(0);
    expect(check(candidate(null), "--head", head, "--merge-target").status).toBe(1);
    expect(
      check(candidate("10000000-0000-4000-8000-000000000005"), "--head", head, "--merge-target")
        .status,
    ).toBe(0);
  });

  it("refuses incomplete assessment even with zero findings and allows a completed assessment", () => {
    const body = valid.replace("Assessment: complete", "Assessment: incomplete — budget exhausted");
    expect(check(body).status).toBe(1);
    expect(check(body, "--draft-ok").status).toBe(0);
    expect(check(valid).status).toBe(0);
    expect(check(valid.replace("Assessment: complete\n", ""), "--branch", "task/12").lines).toEqual(
      [expect.stringContaining("no `Assessment: complete` line")],
    );
  });

  it("accepts a body with the counts line, a tagged Rejected line and the footer, without a word", () => {
    expect(check(valid, "--branch", "task/12")).toEqual({ status: 0, lines: [] });
  });

  it("fails a local path anywhere in the body, a code block included, naming its line and what to write instead", () => {
    const at = (line: string) => valid.replace("Closes #12", `Closes #12\n${line}`);
    const refused = [
      ["log `/var/folders/ab/c1/T/lane.log`", "lane.log"],
      ["```\n/Users/jane/work/simlock/src/a.ts:3\n```", "a.ts:3"],
      ["in C:\\Users\\Jane Doe\\out.txt", "out.txt"],
      ["see /tmp/review-9/findings.json", "findings.json"],
    ] as const;
    for (const [line, name] of refused) {
      const result = check(at(line));
      expect(result.status, line).toBe(1);
      expect(result.lines, line).toEqual([
        expect.stringMatching(
          /^pr-body: line [23] holds a local path, ending "(.+)": write it relative to the project directory \(`src\/a\.ts`\), or only its file name; in an example the user is a placeholder: `\/Users\/<user>\/\.\.\.`, `~\/\.\.\.` \(delivery rule 12\)$/,
        ),
      ]);
      expect(result.lines[0]).toContain(`ending "${name}"`);
    }

    const examples = [
      "`/Users/<user>/.simlock`, `/home/me/x`, `~/.simlock/config.json`, `C:\\Users\\you\\x`, `C:\\...`",
      "`pnpm openapi > /tmp/openapi.json`, the lock `/tmp/simlock-<uid>`, `/private/var/tmp/com.apple.x`, `/usr/bin/xcrun`",
      "https://example.com/home/jane/x and src/tmp/a.ts",
    ];
    expect(check(at(examples.join("\n")))).toEqual({ status: 0, lines: [] });
  });

  it("holds a routine's PR to its kind of change, reading the diff from git", () => {
    const repo = mkdtempSync(join(tmpdir(), "pr-body-git-"));
    const git = (...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    git("commit", "-qam", "change");
    const head = git("rev-parse", "HEAD");
    const routine = (branch: string) => {
      const file = join(repo, "body.md");
      writeFileSync(file, valid);
      try {
        execFileSync(
          process.execPath,
          [SCRIPT, "--body-file", file, "--branch", branch, "--base", base, "--head", head],
          {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, GITHUB_ACTIONS: "" },
          },
        );
        return [];
      } catch (error) {
        return (error as { stdout: string }).stdout.split("\n").filter((l) => l !== "");
      }
    };

    expect(routine("chore/garden-comments-2026-10-25")).toEqual([
      expect.stringContaining("this routine's PR must be comments-only, and its diff is full"),
      expect.stringContaining("Code review is skipped on a full diff"),
    ]);
    expect(routine("chore/audit-tests-2026-10-25")).toContainEqual(
      expect.stringContaining("must be tests-only"),
    );
  });
});
