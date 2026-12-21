import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, scriptCommand, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "merge-pr.sh",
);

interface CheckRun {
  readonly name: string;
  readonly status?: string;
  readonly conclusion: string | null;
  readonly details_url?: string | null;
}

interface Status {
  readonly context: string;
  readonly state: string;
  readonly target_url?: string | null;
}

interface Fleet {
  readonly state?: string;
  readonly draft?: boolean;
  readonly labels?: readonly string[];
  readonly body?: string | null;
  readonly mergeableAnswers?: readonly (boolean | null)[];
  readonly runs?: readonly CheckRun[];
  readonly runsAfterRerun?: readonly CheckRun[];
  readonly runReadsInProgress?: number;
  readonly statuses?: readonly Status[];
  readonly statusReadsPending?: number;
  readonly flakyIssues?: readonly { title: string; body: string; pull_request?: object }[];
  readonly failedJobLog?: string;
  readonly repoFromOrigin?: string;
  readonly refusedAsStacked?: boolean;
  readonly stacks?: readonly {
    open: boolean;
    pull_requests: { number: number; state: string }[];
  }[];
  readonly runsByPr?: Readonly<Record<number, readonly CheckRun[]>>;
  readonly target?: number;
  readonly feature?: Feature;
  readonly bug?: Bug;
  readonly paused?: string;
  readonly fastTrackMergesToday?: number;
  readonly issueLabels?: Readonly<Record<number, readonly string[]>>;
  readonly issueAuthors?: Readonly<Record<number, string>>;
  readonly duringChecks?: Late;
  // why: the PR's review threads as GraphQL answers them, each a list of its comments' authors;
  // null is a read GitHub refuses.
  readonly threads?: readonly Thread[] | null;
  // why: the file whose presence makes the head move: `gated` once its checks were read,
  // `mergeable-reads` once GitHub was asked whether it merges.
  readonly movedAfter?: "gated" | "mergeable-reads";
}

// why: what changes while the gate waits for CI: read once the head's check runs were.
interface Late {
  readonly labels?: readonly string[];
  readonly paused?: string;
  readonly issueLabels?: Readonly<Record<number, readonly string[]>>;
  readonly threads?: readonly Thread[];
}

interface Thread {
  readonly by: readonly string[];
  readonly resolved?: boolean;
}

// why: the bug a PR from `bug/<number>` fixes, as fast-track.mjs reads it: the issue's labels
// and the files the PR changes.
interface Bug {
  readonly number: number;
  readonly labels: readonly string[];
  readonly files: readonly string[];
}

// why: the feature behind the PRs' `Closes #<n>`: its parent link, sub-issues, the files each
// PR changes, and each ADR file's text at the top PR's head.
interface Feature {
  readonly issue: number;
  readonly parent: number;
  readonly subIssues: readonly { number: number; state: string }[];
  readonly files: Readonly<Record<number, readonly string[]>>;
  readonly adrs: Readonly<Record<string, string>>;
}

const VALID_BODY =
  "## Review\n\nSpec review: skipped. Code review: skipped. Claims review: skipped.\n" +
  "Rounds: 0. Tokens: n/a.\n\n*Written by an agent.*\n";

const QUALITY = "https://github.com/o/r/actions/runs/77/job/5";
const run = (conclusion: string | null, name = "Quality"): CheckRun => ({
  name,
  status: "completed",
  conclusion,
  details_url: QUALITY,
});

// why: the fake answers repo-scoped REST only, as a cloud session's proxy does, and runs each
// `-q` filter through jq, so the script's own filters decide what it sees.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const d = process.env.FAKE_GH_DIR;
const fleet = JSON.parse(fs.readFileSync(d + "/fleet.json", "utf8"));
const args = process.argv.slice(2);
const fail = () => {
  process.stderr.write("fake gh: unexpected: " + args.join(" ") + "\\n");
  process.exit(9);
};
const count = (name) => {
  const f = d + "/" + name;
  const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
  fs.writeFileSync(f, String(n + 1));
  return n;
};
const line = args.join(" ");
if (line === "run view 77 --log-failed") {
  process.stdout.write(fleet.log);
  process.exit(0);
}
if (line === "run rerun 77 --failed") {
  fs.appendFileSync(d + "/reran", "rerun\\n");
  process.exit(0);
}
const stacked = line.match(/^stack merge (\\d+) --yes --squash$/);
if (stacked !== null) {
  fs.writeFileSync(d + "/merged", stacked[1]);
  process.exit(0);
}
const late = fs.existsSync(d + "/gated") ? fleet.late : {};
if (args[0] === "api" && args[1] === "graphql" && args.includes("number=" + fleet.target)) {
  const threads = late.threads ?? fleet.threads;
  if (threads === null) {
    process.stderr.write("gh: Bad credentials (HTTP 401)\\n");
    process.exit(1);
  }
  const nodes = threads.map((t, i) => ({
    id: "T" + i,
    isResolved: t.resolved === true,
    isOutdated: false,
    path: "src/a.ts",
    line: 1,
    originalLine: 1,
    comments: { nodes: t.by.map((login) => ({ author: { login }, body: "Text." })) },
  }));
  const reviewThreads = { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } }));
  process.exit(0);
}
if (args[0] !== "api" || args[1] !== "-X") fail();
const [method, path] = args.slice(2, 4);
const fields = {};
let filter;
for (let i = 4; i < args.length; i += 2) {
  if (args[i] === "-f") fields[args[i + 1].split("=")[0]] = args[i + 1].split("=").slice(1).join("=");
  else if (args[i] === "-q") filter = args[i + 1];
  else if (args[i] !== "-H") fail();
}
const page = (items) => {
  const p = Number(fields.page);
  if (fields.per_page !== "100" || !(p >= 1)) fail();
  return items.slice((p - 1) * 100, p * 100);
};
let value;
const pr = (path.match(/^repos\\/o\\/r\\/(?:pulls|commits)\\/(?:abc)?(\\d+)/) ?? [])[1];
if (method === "PUT" && path === "repos/o/r/pulls/" + fleet.target + "/merge" && fields.merge_method === "squash") {
  if (fleet.refusedAsStacked) {
    process.stderr.write("Pull request #" + fleet.target + " is part of a stack\\n");
    process.exit(1);
  }
  fs.writeFileSync(d + "/merged", fields.sha ?? "");
  value = { merged: true };
} else if (method !== "GET") {
  fail();
} else if (path === "repos/o/r/actions/variables/AGENTS_PAUSED") {
  const paused = late.paused ?? fleet.paused;
  if (paused === null) {
    process.stderr.write("gh: Not Found (HTTP 404)\\n");
    process.exit(1);
  }
  value = { value: paused };
} else if (path === "repos/o/r/pulls" && fields.state === "closed") {
  const now = new Date().toISOString();
  value = page(Array.from({ length: fleet.mergesToday }, (_, i) => ({ head: { ref: "bug/" + (900 + i) }, merged_at: now, updated_at: now })));
} else if (/^repos\\/o\\/r\\/issues\\/9\\d\\d$/.test(path)) {
  value = { labels: [{ name: "fast-track" }] };
} else if (path === "repos/o/r/stacks?pull_request=" + fleet.target) {
  value = fleet.stacks;
} else if (path === "repos/o/r/pulls/" + pr) {
  const asked = filter !== undefined && filter.includes("mergeable") ? count("mergeable-reads") : 0;
  value = {
    state: fleet.state,
    draft: fleet.draft,
    labels: (late.labels ?? fleet.labels).map((name) => ({ name })),
    body: fleet.body,
    head: { ref: fleet.bug === null ? "chore/x" : "bug/" + fleet.bug.number, sha: fs.existsSync(d + "/" + fleet.movedAfter) ? "abc" + pr + "9" : "abc" + pr },
    mergeable: fleet.mergeable[Math.min(asked, fleet.mergeable.length - 1)],
    additions: 0,
    deletions: 0,
    changed_files: 1,
  };
} else if (fleet.bug !== null && path === "repos/o/r/issues/" + fleet.bug.number) {
  value = { state: "open", user: { login: "ann" }, assignees: [], labels: fleet.bug.labels.map((name) => ({ name })) };
} else if (/^repos\\/o\\/r\\/issues\\/\\d+$/.test(path)) {
  const n = path.split("/").pop();
  value = { state: "open", user: { login: fleet.issueAuthors[n] ?? "ann" }, assignees: [], labels: ({ ...fleet.issueLabels, ...late.issueLabels }[n] ?? []).map((name) => ({ name })) };
} else if (/^repos\\/o\\/r\\/collaborators\\/\\w+\\/permission$/.test(path)) {
  if (path.split("/")[4] !== "ann") {
    process.stderr.write("gh: Not Found (HTTP 404)\\n");
    process.exit(1);
  }
  value = { permission: "write" };
} else if (fleet.bug !== null && path === "repos/o/r/issues/" + fleet.target + "/comments") {
  value = fields.page ? page([]) : [{ body: fleet.ledger }];
} else if (path === "repos/o/r/commits/abc" + pr + "/check-runs") {
  if (fields.page === "1") fs.appendFileSync(d + "/gated", pr + "\\n");
  const pending = fields.page === "1" && count("run-reads") < fleet.pendingReads;
  const runs =
    fleet.runsByPr[pr] ?? (fs.existsSync(d + "/reran") ? fleet.runsAfterRerun : fleet.runs);
  const shown = pending ? runs.map((r) => ({ ...r, status: "in_progress", conclusion: null })) : runs;
  value = { total_count: runs.length, check_runs: page(shown) };
} else if (path === "repos/o/r/commits/abc" + pr + "/status") {
  const pending = fields.page === "1" && count("status-reads") < fleet.statusPendingReads;
  const shown = pending ? fleet.statuses.map((s) => ({ ...s, state: "pending" })) : fleet.statuses;
  value = { state: "pending", statuses: page(shown) };
} else if (path === "repos/o/r/issues" && fields.labels === "flaky-test" && fields.state === "open") {
  value = fleet.flakyIssues;
} else if (fleet.feature !== null && path === "repos/o/r/issues/" + fleet.feature.issue + "/parent") {
  value = { number: fleet.feature.parent };
} else if (/^repos\\/o\\/r\\/issues\\/\\d+\\/parent$/.test(path)) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
} else if (fleet.feature !== null && path === "repos/o/r/issues/" + fleet.feature.parent + "/sub_issues") {
  value = page(fleet.feature.subIssues);
} else if (/^repos\\/o\\/r\\/pulls\\/\\d+\\/files$/.test(path)) {
  const files = fleet.feature === null ? (fleet.bug?.files ?? []) : (fleet.feature.files[pr] ?? []);
  value = page(files.map((filename) => ({ filename, status: "modified" })));
} else if (fleet.feature !== null && path.startsWith("repos/o/r/contents/") && fields.ref === "abc" + fleet.target) {
  process.stdout.write(fleet.feature.adrs[path.slice("repos/o/r/contents/".length)] ?? "");
  process.exit(0);
} else {
  fail();
}
const json = JSON.stringify(value);
process.stdout.write(filter === undefined ? json : execFileSync("jq", ["-r", filter], { input: json, encoding: "utf8" }));
`;

function fleetFile(fleet: Fleet) {
  const f = {
    state: "open",
    draft: false,
    labels: [],
    body: VALID_BODY,
    mergeableAnswers: [true],
    runs: [run("success")],
    runReadsInProgress: 0,
    statuses: [],
    statusReadsPending: 0,
    flakyIssues: [],
    failedJobLog: "",
    refusedAsStacked: false,
    stacks: [],
    runsByPr: {},
    target: 7,
    fastTrackMergesToday: 0,
    issueLabels: {},
    issueAuthors: {},
    movedAfter: "never",
    duringChecks: {},
    threads: [],
    ...fleet,
  };
  return {
    state: f.state,
    draft: f.draft,
    labels: f.labels,
    body: f.body,
    mergeable: f.mergeableAnswers,
    runs: f.runs,
    runsAfterRerun: f.runsAfterRerun ?? f.runs,
    pendingReads: f.runReadsInProgress,
    statuses: f.statuses,
    statusPendingReads: f.statusReadsPending,
    flakyIssues: f.flakyIssues,
    log: f.failedJobLog,
    refusedAsStacked: f.refusedAsStacked,
    stacks: f.stacks,
    runsByPr: f.runsByPr,
    target: f.target,
    feature: f.feature ?? null,
    bug: f.bug ?? null,
    paused: f.paused ?? null,
    ledger: "## Review ledger\n\nRound 1: " + "a".repeat(40) + '\n```json\n{"findings": []}\n```',
    mergesToday: f.fastTrackMergesToday,
    issueLabels: f.issueLabels,
    issueAuthors: f.issueAuthors,
    movedAfter: f.movedAfter,
    late: f.duringChecks,
    threads: f.threads,
  };
}

function runScript(target: number, env: NodeJS.ProcessEnv, cwd: string | undefined) {
  const ran = spawnSync(...scriptCommand(SCRIPT, [String(target)]), {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: ran.status, output: ran.stdout + ran.stderr };
}

function gate(fleet: Fleet = {}) {
  const dir = mkdtempSync(join(tmpdir(), "merge-pr-"));
  writeFileSync(join(dir, "fleet.json"), JSON.stringify(fleetFile(fleet)));
  writeFakeCommand(dir, "gh", FAKE_GH);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...fakeCommandEnv(dir),
    FAKE_GH_DIR: dir,
    MERGE_PR_POLL_SECONDS: "0",
    GH_REPO: "o/r",
  };
  let cwd: string | undefined;
  if (fleet.repoFromOrigin !== undefined) {
    delete env.GH_REPO;
    cwd = join(dir, "clone");
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["remote", "add", "origin", fleet.repoFromOrigin], { cwd });
  }
  const { status, output } = runScript(fleet.target ?? 7, env, cwd);
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  return {
    status,
    output,
    reruns: read("reran") === "" ? 0 : read("reran").trim().split("\n").length,
    mergeableReads: Number(read("mergeable-reads") || 0),
    statusReads: Number(read("status-reads") || 0),
    merged: existsSync(join(dir, "merged")),
    mergedSha: read("merged"),
    gated: read("gated").split("\n").filter(Boolean).map(Number),
  };
}

// why: a gate starts the script, its fake gh and git many times, 3 to 12 s on a Windows runner and
// more under load, where it is 1 s elsewhere.
const TIMEOUT = 90_000;

describe("merge-pr.sh gates on the PR", { timeout: TIMEOUT }, () => {
  it("merges an open, ready PR with a valid body, green CI and no conflict, through the REST merge", () => {
    const result = gate();
    expect(result.output).toContain("merged #7");
    expect(result.merged).toBe(true);
    expect(result.mergedSha).toBe("abc7");
    expect(result.status).toBe(0);
  });

  it("merges the head SHA whose checks it read, and nothing when the PR got a commit after that read", () => {
    for (const movedAfter of ["gated", "mergeable-reads"] as const) {
      const moved = gate({ movedAfter });
      expect(moved.merged, movedAfter).toBe(false);
      expect(moved.output).toContain("not merged: PR #7 got a new commit while the gate ran");
    }
  });
});

describe("merge-pr.sh reading CI", { timeout: TIMEOUT }, () => {
  it("does not merge when a check run timed out, naming the check", () => {
    const result = gate({ runs: [run("success"), run("timed_out", "Console")] });
    expect(result.merged).toBe(false);
    expect(result.output).toContain("not merged: CI not green on PR #7: fail Console;");
  });
});

const STACK = [
  { open: false, pull_requests: [{ number: 3, state: "closed" }] },
  { open: true, pull_requests: [11, 12, 13].map((number) => ({ number, state: "open" })) },
];
const stackRuns = (ci: Record<number, "success" | "failure">) =>
  Object.fromEntries(Object.entries(ci).map(([pr, c]) => [pr, [run(c)]]));

describe("merge-pr.sh on a stacked PR", { timeout: TIMEOUT }, () => {
  it("merges nothing when a PR below the one asked for fails a gate", () => {
    const result = gate({
      target: 12,
      stacks: STACK,
      runsByPr: stackRuns({ 11: "failure", 12: "success", 13: "success" }),
    });

    expect(result.status).toBe(1);
    expect(result.merged).toBe(false);
    expect(result.output).toContain("CI not green on PR #11");
  });
});
