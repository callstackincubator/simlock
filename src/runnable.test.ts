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

function runnable(world: Record<string, unknown>) {
  const file = join(mkdtempSync(join(tmpdir(), "runnable-")), "world.json");
  writeFileSync(file, JSON.stringify(world));
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "10", "--world", file], {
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

  it("fails on a Depends on number that does not exist and on a cycle", () => {
    const missing = runnable({ 10: { subIssues: [11] }, 11: ready(depends(99)) });
    const cycle = runnable({
      10: { subIssues: [11, 12] },
      11: ready(depends(12)),
      12: ready(depends(11)),
    });

    expect(missing.status).toBe(1);
    expect(missing.lines).toContain("B 11 Depends on: #99 does not exist; fix the line");
    expect(missing.lines.at(-1)).toBe("runnable: none");
    expect(cycle.status).toBe(1);
    expect(cycle.lines).toContain(
      "B 11 Depends on: a cycle: #11 → #12 → #11; drop one of its lines",
    );
    expect(cycle.lines.at(-1)).toBe("runnable: none");
  });
});

const LONG_AGO = "2026-01-01T00:00:00Z";
const NOW_REAL = new Date().toISOString();
const NOT_FOUND = { $status: 404, $message: "Branch not found" };
const newBug = { labels: ["bug:new"] };
const claimed = { labels: ["bug:ready"], assignees: ["ann"] };

function check(mode: string[], world: Record<string, unknown>) {
  const file = join(mkdtempSync(join(tmpdir(), "runnable-")), "world.json");
  writeFileSync(file, JSON.stringify(world));
  const result = spawnSync(process.execPath, [SCRIPT, ...mode, "--world", file], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { status: result.status, out: result.stdout };
}

const bugCheck = (world: Record<string, unknown>) => check(["--bug", "20"], world);

describe("runnable.mjs --bug", () => {
  it("lets an open, unassigned bug:new run when no PR is open", () => {
    expect(bugCheck({ 20: newBug })).toEqual({ status: 0, out: "run\n" });
  });

  it("holds it on an open bug PR of this repository whose issue is open and assigned", () => {
    const result = bugCheck({
      20: newBug,
      21: claimed,
      pulls: [{ number: 30, head: "bug/21", fork: false }],
    });

    expect(result).toEqual({
      status: 1,
      out: "held: PR #30 (bug/21) is open and #21 is assigned to ann; one bug at a time, run again when it merges\n",
    });
  });

  it.each([
    [
      "a fork's draft PR whose issue is closed",
      { 21: { state: "closed" }, pulls: [{ number: 30, head: "bug/21", fork: true }] },
    ],
    [
      "a fork's PR whose issue is open and assigned",
      { 21: claimed, pulls: [{ number: 30, head: "bug/21", fork: true }] },
    ],
    [
      "a PR of this repository whose issue is closed",
      {
        21: { ...claimed, state: "closed" },
        pulls: [{ number: 30, head: "bug/21", fork: false }],
      },
    ],
    [
      "a parked PR, its issue open with no assignee",
      {
        21: { labels: ["bug:blocked", "fast-track"] },
        pulls: [{ number: 30, head: "bug/21", fork: false }],
      },
    ],
    [
      "an assigned task with an open PR",
      {
        21: { labels: ["task:ready"], assignees: ["ann"] },
        pulls: [{ number: 30, head: "task/21", fork: false }],
      },
    ],
    ["an unassigned bug:ready", { 20: { labels: ["bug:ready", "fast-track"] } }],
  ])("does not hold it on %s", (_, world) => {
    expect(bugCheck({ 20: newBug, ...world })).toEqual({ status: 0, out: "run\n" });
  });

  it.each([
    ["a closed bug", { state: "closed", labels: ["bug:new"] }, "held: #20 is closed\n"],
    ["a bug someone took", { ...newBug, assignees: ["ann"] }, "held: #20 is assigned to ann\n"],
    [
      "a blocked bug",
      { labels: ["bug:blocked", "fast-track"] },
      "held: #20 carries bug:blocked, not bug:new or bug:ready\n",
    ],
  ])("holds %s whatever else is open", (_, issue, out) => {
    const liveClaim = { 21: claimed, pulls: [{ number: 30, head: "bug/21", fork: false }] };

    expect(bugCheck({ 20: issue, ...liveClaim })).toEqual({ status: 1, out });
  });

  it("does not hold it on a claim that went quiet for more than 24 hours", () => {
    const claim = (updatedAt: string, pullAt: string, branchAt?: string) =>
      bugCheck({
        now: "2026-11-20T12:00:00Z",
        20: newBug,
        21: { ...claimed, updatedAt },
        pulls: [{ number: 30, head: "bug/21", fork: false, updatedAt: pullAt }],
        branches: branchAt === undefined ? {} : { "bug/21": branchAt },
      });
    const old = "2026-11-19T11:59:00Z";
    const fresh = "2026-11-19T12:01:00Z";

    expect(claim(old, old).out).toBe("run\n");
    expect(claim(old, old, old).out).toBe("run\n");
    expect(claim(fresh, old).status).toBe(1);
    expect(claim(old, fresh).status).toBe(1);
    expect(claim(old, old, fresh).status).toBe(1);
  });

  it(
    "reads GitHub's open PRs, the claim's issue and its branch: a fork's PR holds nothing, and a claim holds while any of the three moved in 24 hours",
    { timeout: 60_000 },
    () => {
      const pull = (number: number, ref: string, from: string | null, at = NOW_REAL) => ({
        number,
        head: { ref, repo: from === null ? null : { full_name: from } },
        updated_at: at,
      });
      const check = (pulls: unknown[], issueAt = NOW_REAL, branch: unknown = NOT_FOUND) => {
        const gh = fakeGh({
          "repos/o/r/pulls?state=open": pulls,
          "repos/o/r/issues/21": { updated_at: issueAt },
          "repos/o/r/branches/bug/21": branch,
          graphql: {
            $issues: {
              20: graphqlIssue(20, { labels: ["bug:new"] }),
              21: graphqlIssue(21, { labels: ["bug:ready"], assignees: ["ann"] }),
              22: graphqlIssue(22, { labels: ["bug:new"], state: "CLOSED" }),
            },
          },
        });
        const out = spawnSync(process.execPath, [SCRIPT, "--bug", "20"], {
          cwd: ROOT,
          encoding: "utf8",
          env: gh.env,
        });
        return out.stdout || out.stderr;
      };
      const branchAt = (date: string) => ({ commit: { commit: { committer: { date } } } });
      const ours = pull(33, "bug/21", "o/r", LONG_AGO);

      expect(check([pull(31, "bug/22", "eve/r"), pull(32, "bug/21", null)])).toBe("run\n");
      expect(check([pull(31, "bug/22", "eve/r"), pull(33, "bug/21", "O/R")])).toMatch(
        /^held: PR #33 \(bug\/21\) is open and #21 is assigned to ann;/,
      );
      expect(check([ours], LONG_AGO)).toBe("run\n");
      expect(check([ours], LONG_AGO, branchAt(LONG_AGO))).toBe("run\n");
      expect(check([ours], LONG_AGO, branchAt(NOW_REAL))).toMatch(/^held: PR #33/);
      expect(check([ours], NOW_REAL)).toMatch(/^held: PR #33/);
      expect(check([pull(33, "bug/21", "o/r")], LONG_AGO)).toMatch(/^held: PR #33/);
    },
  );
});

const NOW = "2026-11-20T12:00:00Z";
const QUIET = "2026-11-19T11:00:00Z";
const task = (extra: object = {}) => ({ labels: ["task:ready"], ...extra });
const taken = (extra: object = {}) => task({ assignees: ["ann"], ...extra });
const start = (n: number, world: Record<string, unknown>) =>
  check(["--start", String(n)], { now: NOW, ...world });

describe("runnable.mjs --start", () => {
  it.each([
    [
      "a planned feature with a runnable task",
      { 50: { labels: ["feature:planned"], subIssues: [51] }, 51: task({ parent: 50 }) },
    ],
    [
      "a ready task outside a feature whose Depends on is closed",
      { 50: task({ body: depends(60) }), 60: { state: "closed" } },
    ],
    ["a ready refactor", { 50: { labels: ["refactor:ready"] } }],
    ["a ready bug with no other bug claimed", { 50: { labels: ["bug:ready"] } }],
  ])("lets %s run", (_, world) => {
    expect(start(50, world)).toEqual({ status: 0, out: "run\n" });
  });

  it.each([
    ["an issue that is closed", { 50: task({ state: "closed" }) }, "#50 is not an open issue"],
    ["an issue someone took", { 50: taken() }, "#50 is assigned to ann"],
    [
      "an issue in another state",
      { 50: { labels: ["task:draft", "os:windows"] } },
      "#50 carries task:draft, os:windows, not feature:planned, task:ready, refactor:ready, bug:ready",
    ],
    [
      "a feature's task",
      { 50: task({ parent: 40 }), 40: { labels: ["feature:planned"], subIssues: [50] } },
      "#50 is a task of #40; it starts with its feature",
    ],
    [
      "a task whose Depends on is open",
      { 50: task({ body: depends(60) }), 60: task() },
      "#50 waits on #60",
    ],
    [
      "a feature with no runnable task",
      {
        50: { labels: ["feature:planned"], subIssues: [51] },
        51: { labels: ["task:draft"], parent: 50 },
      },
      "#50 has no runnable task; runnable.mjs 50 says why",
    ],
    [
      "a feature with a task under a live claim",
      {
        50: { labels: ["feature:planned"], subIssues: [51, 52] },
        51: taken({ parent: 50 }),
        52: task({ parent: 50 }),
      },
      "#50 is being delivered: #51 assigned",
    ],
    [
      "a fast-track bug",
      { 50: { labels: ["bug:ready", "fast-track"] } },
      "#50 carries fast-track; the run that triaged it delivers it, or the Bug sweep",
    ],
    [
      "a ready bug while another bug is claimed",
      {
        50: { labels: ["bug:ready"] },
        21: claimed,
        pulls: [{ number: 30, head: "bug/21", fork: false }],
      },
      "PR #30 (bug/21) is open and #21 is assigned to ann; one bug at a time, run again when it merges",
    ],
  ])("holds %s", (_, world, why) => {
    expect(start(50, world)).toEqual({ status: 1, out: `held: ${why}\n` });
  });

  it("holds the fourth delivery: a feature's claimed tasks count once, a quiet claim not at all", () => {
    const feature = {
      10: { labels: ["feature:planned"], subIssues: [11, 12] },
      11: taken({ parent: 10 }),
      12: taken({ parent: 10 }),
    };
    const two = { ...feature, 20: taken(), 50: task() };
    const dead = taken({ updatedAt: QUIET });

    expect(start(50, two)).toEqual({ status: 0, out: "run\n" });
    expect(start(50, { ...two, 30: { labels: ["bug:new"], assignees: ["ann"] } })).toEqual({
      status: 1,
      out: "held: 3 deliveries are running (#10, #20, #30), at most 3 at once; run again when one ends\n",
    });
    expect(start(50, { ...two, 30: dead })).toEqual({ status: 0, out: "run\n" });
    expect(
      start(50, {
        ...two,
        30: dead,
        pulls: [{ number: 31, head: "task/30", fork: false, updatedAt: NOW }],
      }).status,
    ).toBe(1);
  });

  it("starts the lowest numbers when more wait than may start, skipping what is held", () => {
    const world = {
      10: taken(),
      20: taken(),
      40: { labels: ["refactor:ready"] },
      45: task({ parent: 44 }),
      44: { labels: ["feature:spec"], subIssues: [45] },
      50: task(),
    };

    expect(start(40, world)).toEqual({ status: 0, out: "run\n" });
    expect(start(50, world)).toEqual({
      status: 1,
      out: "held: 1 more delivery may start and #40 came first; run again when one ends\n",
    });
    expect(start(50, { ...world, 40: { labels: ["refactor:new"] } }).out).toBe("run\n");
  });
});

describe("runnable.mjs --next", () => {
  const next = (world: Record<string, unknown>) => check(["--next"], { now: NOW, ...world });

  it("names the lowest number that may start", () => {
    const world = {
      40: task({ parent: 39 }),
      39: { labels: ["feature:spec"] },
      45: { labels: ["refactor:ready"] },
      50: task(),
    };

    expect(next(world)).toEqual({ status: 0, out: "run #45\n" });
  });

  it("holds when nothing waits, and when three deliveries run", () => {
    const busy = { 10: taken(), 20: taken(), 30: taken(), 50: task() };

    expect(next({ 40: { labels: ["task:draft"] } })).toEqual({
      status: 1,
      out: "held: nothing waits to start\n",
    });
    expect(next(busy).out).toBe(
      "held: 3 deliveries are running (#10, #20, #30), at most 3 at once; run again when one ends\n",
    );
  });
});

describe("runnable.mjs --start on GitHub", () => {
  it(
    "reads the open issues and each claim's branch: a claim whose branch moved counts toward the 3, a quiet one does not",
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
      expect(moved.out).toBe(
        "held: 3 deliveries are running (#10, #20, #30), at most 3 at once; run again when one ends\n",
      );
      expect(moved.calls).toContain("api -X GET repos/o/r/branches/task/30");
    },
  );
});
