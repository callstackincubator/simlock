import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeGh, graphqlIssue } from "./test-support/fake-gh.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "runnable.mjs");

const depends = (...numbers: number[]) =>
  `## Scope\n\nx\n\n## Depends on\n\n${numbers.map((n) => `- #${n}`).join("\n")}\n`;
const ready = (body: string, extra: object = {}) => ({ body, labels: ["task:ready"], ...extra });

function runnable(world: Record<string, unknown>, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "runnable-")), "world.json");
  writeFileSync(file, JSON.stringify(world));
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "10", "--world", file, ...args], {
      cwd: ROOT,
      encoding: "utf8",
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

describe("runnable.mjs", () => {
  it("lists the open, ready, unassigned tasks whose dependencies are closed or have a ready PR, and says why each other one waits", () => {
    const result = runnable({
      10: { subIssues: [11, 12, 13, 14, 15, 16, 17] },
      11: ready(depends(), { state: "closed" }),
      12: ready(depends(11)),
      13: ready(depends(12), { prs: [{ number: 90, draft: false }] }),
      14: ready(depends(13)),
      15: ready(depends(16)),
      16: ready(depends(), { prs: [{ number: 91, draft: true }], assignees: ["agent"] }),
      17: { body: depends(), labels: ["task:draft"] },
    });

    expect(result).toEqual({
      status: 0,
      lines: [
        "chain 4 of 7 tasks",
        "waiting #13: on #12 (no PR)",
        "waiting #15: on #16 (PR in draft)",
        "waiting #16: assigned to agent",
        "waiting #17: labelled task:draft",
        "runnable: #12 #14",
      ],
    });
  });

  it("advances from a ready stack PR to an unclaimed successor only once", () => {
    const next = (draft: boolean, assignees: string[] = []) =>
      runnable(
        {
          10: { labels: ["feature:planned"], subIssues: [11, 12, 13] },
          11: ready(depends(), { assignees: ["me"], prs: [{ number: 90, draft }] }),
          12: ready(depends(11), { assignees }),
          13: ready(depends(12)),
        },
        "--after",
        "90",
      );
    expect(next(false).lines).toEqual(["12"]);
    expect(next(true).status).toBe(1);
    expect(next(false, ["me"]).lines).toEqual(["none"]);
  });

  it("holds a task on an open issue of another feature, prints it as depends-outside, and notes a closed one", () => {
    const result = runnable({
      10: { subIssues: [11] },
      11: ready(depends(30, 31)),
      30: { state: "closed" },
      31: { parent: 40 },
    });

    expect(result).toEqual({
      status: 0,
      lines: [
        "N 11 Depends on: #30 is closed, so the line orders nothing; drop it",
        "N 11 Depends on: depends-outside #31 (open, feature #40)",
        "chain 1 of 1 tasks",
        "waiting #11: on #31 (open, outside this feature)",
        "runnable: none",
      ],
    });
  });
});

const LONG_AGO = "2026-01-01T00:00:00Z";
const NOW_REAL = new Date().toISOString();
const NOT_FOUND = { $status: 404, $message: "Branch not found" };

describe("runnable.mjs --start on GitHub", () => {
  it(
    "allows another independent start regardless of activity on existing branches",
    { timeout: 60_000 },
    () => {
      const rest = (number: number, labels: string[], assignees: string[], at = NOW_REAL) => ({
        number,
        labels: labels.map((name) => ({ name })),
        assignees: assignees.map((login) => ({ login })),
        parent_issue_url: null,
        updated_at: at,
      });
      const start = (branch: unknown) => {
        const gh = fakeGh({
          "repos/o/r/issues?state=open": [
            rest(10, ["task:ready"], ["ann"]),
            rest(20, ["bug:ready"], ["ann"]),
            rest(30, ["task:ready"], ["ann"], LONG_AGO),
            rest(50, ["task:ready"], []),
            { ...rest(60, [], []), pull_request: {} },
          ],
          "repos/o/r/pulls?state=open": [],
          "repos/o/r/branches/task/10": NOT_FOUND,
          "repos/o/r/branches/bug/20": NOT_FOUND,
          "repos/o/r/branches/task/30": branch,
          graphql: { $issues: { 50: graphqlIssue(50, { labels: ["task:ready"] }) } },
        });
        const out = spawnSync(process.execPath, [SCRIPT, "--start", "50"], {
          cwd: ROOT,
          encoding: "utf8",
          env: gh.env,
        });
        return { out: out.stdout || out.stderr, calls: gh.calls().map((c) => c.join(" ")) };
      };
      const moved = start({ commit: { commit: { committer: { date: NOW_REAL } } } });

      expect(start(NOT_FOUND).out).toBe("run\n");
      expect(moved.out).toBe("run\n");
      expect(moved.calls).not.toContain("api -X GET repos/o/r/branches/task/30");
    },
  );
});
