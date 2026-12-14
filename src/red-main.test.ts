import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");
const FOOTER = "*Written by an agent.*";

interface Run {
  readonly id: number;
  readonly name?: string;
  readonly event?: string;
  readonly sha: string;
  readonly conclusion: string;
  readonly attempt?: number;
}

// why: `main` as the two scripts read it: its runs newest first, each failed run's log and its
// previous try's (`before`), the
// commits and files between two SHAs, the PR that merged a commit, and the issues.
interface Main {
  readonly runs: readonly Run[];
  readonly logs?: Readonly<Record<number, string>>;
  readonly before?: Readonly<Record<number, string>>;
  readonly jobsBefore?: readonly string[];
  readonly flaky?: readonly { title: string; body: string }[];
  readonly pushed?: Readonly<Record<string, { files: string[]; commits: string[] }>>;
  readonly merged?: Readonly<Record<string, { number: number; ref: string; body?: string }>>;
  readonly labels?: Readonly<Record<number, readonly string[]>>;
  readonly open?: readonly { number: number; title: string; body: string }[];
  readonly paused?: string;
  readonly pausedFromRead?: number;
  readonly revertRefused?: string;
  readonly openIssue?: readonly number[];
  readonly openPulls?: readonly { number: number; body: string }[];
  readonly bugComments?: Readonly<
    Record<number, readonly (string | { body: string; by: string })[]>
  >;
  readonly refused?: readonly string[];
}

const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const d = process.env.FAKE_GH_DIR;
const main = JSON.parse(fs.readFileSync(d + "/main.json", "utf8"));
const args = process.argv.slice(2);
const line = args.join(" ");
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const missing = () => { process.stderr.write("gh: Not Found (HTTP 404)\n"); process.exit(1); };
const wrote = (what) => fs.appendFileSync(d + "/calls", what + "\n");
const field = (name) => (args.find((a) => a.startsWith(name + "=")) ?? "").slice(name.length + 1);
const shape = (r, at) => ({ id: r.id, name: r.name ?? "CI", event: r.event ?? "push", head_sha: r.sha, conclusion: r.conclusion, run_attempt: r.attempt ?? 1, created_at: new Date(Date.UTC(2026, 10, 20, 12, 0, -at)).toISOString() });
const runs = main.runs.map(shape);
let r;
if (line.startsWith("run list --branch main --limit 100 --json")) out(runs.map((x) => ({ databaseId: x.id, workflowName: x.name, headSha: x.head_sha, conclusion: x.conclusion, createdAt: x.created_at })));
if ((r = /^run view (\d+) --log-failed$/.exec(line))) out(main.logs[r[1]] ?? "");
if ((r = /^run view (\d+) --attempt 1 --log-failed -R o\/r$/.exec(line))) out(main.before[r[1]] ?? "");
if ((r = /^run view (\d+) --json jobs$/.exec(line))) out({ jobs: [{ name: "Static checks", conclusion: "failure" }] });
const refused = (what) => (main.refused ?? []).includes(what) && (process.stderr.write("gh: Server Error (HTTP 502)\n"), process.exit(1));
if ((r = /^run rerun (\d+) --failed -R o\/r$/.exec(line))) { refused("rerun " + r[1]); wrote("rerun " + r[1]); out(""); }
if (line === "api user -q .login") out("me\n");
if (args[0] === "api" && args[1] === "graphql") {
  if (main.revertRefused !== undefined) { process.stderr.write(main.revertRefused + "\n"); process.exit(1); }
  wrote("revert " + field("id") + "\n" + field("body"));
  out("88\n");
}
const [, , method, path] = args;
const at = (/^repos\/o\/r\/(.*)$/.exec(path ?? "") ?? [])[1] ?? "";
if (method === "POST" && at === "issues") { wrote("issue " + args.slice(4).filter((a) => a !== "-f").join("\n")); out({ number: 77 }); }
if ((method === "PATCH" || method === "POST" || method === "DELETE") && /^issues\/(\d+(\/labels(\/[\w-]+)?|\/comments)?|comments\/\d+)$/.test(at)) { refused(method + " " + at); wrote(method + " " + at + " " + args.slice(4).filter((a) => a !== "-f").join("\n")); out({ id: 600 }); }
if (method !== "GET") { process.stderr.write("fake gh: unexpected: " + line + "\n"); process.exit(9); }
if (at === "actions/variables/AGENTS_PAUSED") {
  const reads = fs.existsSync(d + "/pause-reads") ? Number(fs.readFileSync(d + "/pause-reads", "utf8")) : 0;
  fs.writeFileSync(d + "/pause-reads", String(reads + 1));
  main.paused === undefined || reads < (main.pausedFromRead ?? 0) ? missing() : out(main.paused + "\n");
}
if (at === "actions/runs" && line.includes("branch=main") && line.includes("event=push")) out({ workflow_runs: runs.filter((x) => x.event === "push") });
if ((r = /^actions\/runs\/(\d+)$/.exec(at))) out(runs.find((x) => String(x.id) === r[1]));
if (/^actions\/runs\/\d+\/attempts\/1\/jobs$/.test(at)) out({ jobs: main.jobsBefore.map((name) => ({ name, conclusion: "failure" })) });
if (at === "issues" && line.includes("labels=flaky-test")) out(main.flaky);
if (at === "issues" && line.includes("state=open")) out(line.includes("page=1") ? main.open : []);
if ((r = /^issues\/(\d+)$/.exec(at))) out({ state: (main.openIssue ?? []).includes(Number(r[1])) ? "open" : "closed", labels: (main.labels[r[1]] ?? []).map((name) => ({ name })) });
if ((r = /^issues\/(\d+)\/comments$/.exec(at))) out(((main.bugComments ?? {})[r[1]] ?? []).map((c, i) => ({ id: 500 + i, body: c.body ?? c, user: { login: c.by ?? "me" } })));
if (at === "pulls" && line.includes("state=open")) out(line.includes("page=1") ? main.openPulls ?? [] : []);
if ((r = /^compare\/(\w+)\.\.\.(\w+)$/.exec(at))) {
  const pushed = main.pushed[r[1] + ".." + r[2]];
  out({ files: pushed.files.map((filename) => ({ filename })), commits: pushed.commits.map((sha) => ({ sha, commit: { message: "fix: " + sha + "\n\nbody" } })) });
}
if ((r = /^commits\/(\w+)\/pulls$/.exec(at))) {
  const merged = main.merged[r[1]];
  out(merged === undefined ? [] : [{ number: merged.number, node_id: "PR_" + merged.number, merged_at: "2026-11-20T11:00:00Z", head: { ref: merged.ref }, body: merged.body ?? null }]);
}
if ((r = /^commits\/(\w+)$/.exec(at))) out({ parents: [{ sha: "parentof" + r[1] }] });
process.stderr.write("fake gh: unexpected: " + line + "\n");
process.exit(9);
`;

const fails = (test: string) => `Quality\tUnit tests\t2026-11-20T12:00:00Z  FAIL  ${test}\n`;
const LEASE = "src/leasing/lease.test.ts > a lease > ends";
const QUEUE = "src/core/queue.test.ts > the queue > drains";
const FLAKY = "e2e/gateway.test.ts > a gateway fails fast";

function script(name: string, main: Main, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "red-main-"));
  const filled = {
    logs: {},
    before: {},
    jobsBefore: ["Static checks"],
    flaky: [],
    pushed: {},
    merged: {},
    labels: {},
    open: [],
    ...main,
  };
  writeFileSync(join(dir, "main.json"), JSON.stringify(filled));
  writeFakeCommand(dir, "gh", FAKE_GH);
  const result = spawnSync(process.execPath, [join(SCRIPTS, name), ...args], {
    encoding: "utf8",
    env: { ...process.env, ...fakeCommandEnv(dir), FAKE_GH_DIR: dir, GH_REPO: "o/r" },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "";
  return { status: result.status, out: result.stdout + result.stderr, calls };
}

// why: the progress comment red-main keeps on the bug it filed, as it writes it; `requests` are
// the fast-track requests the merge closed, which the comment names once any is among them.
const marker = (pr: number, reopened: string, requests = "", held = "as `bug:blocked`") =>
  `red-main: the revert of #40 is #${pr}, for the maintainer to merge. Reopened ${held}: ${reopened === "" ? "none yet" : `#${reopened.replaceAll(",", ", #")}`}.\n\n` +
  `<!-- red-main revert-of=40 pr=${pr} reopened=${reopened}${requests === "" ? "" : ` requests=${requests}`} -->\n\n*Written by an agent.*`;

const FLAKY_ISSUES = [
  { title: "Flaky: a gateway fails fast", body: "Test: `e2e/gateway.test.ts`" },
];

// why: one fast-track fix, merged as c2 on top of the green c1, whose diff reaches the test
// that then fails on main in both tries of its run.
const BROKEN: Main = {
  runs: [
    { id: 9, sha: "c2", conclusion: "failure", attempt: 2 },
    { id: 8, sha: "c1", conclusion: "success" },
  ],
  logs: { 9: fails(LEASE) + fails(FLAKY) },
  before: { 9: fails(LEASE) + fails(FLAKY) },
  flaky: FLAKY_ISSUES,
  pushed: { "c1..c2": { files: ["src/leasing/lease.ts"], commits: ["c2"] } },
  merged: { c2: { number: 40, ref: "bug/30" } },
  labels: { 30: ["fast-track"] },
};

// why: each case starts node three deep and a fake gh a dozen times.
const TIMEOUT = 60_000;

describe("ci-triage.mjs --branch", { timeout: TIMEOUT }, () => {
  it("sorts the newest push run's failures against everything pushed since the last green push run", () => {
    const result = script(
      "ci-triage.mjs",
      {
        runs: [
          { id: 11, name: "Issue state", event: "issues", sha: "c3", conclusion: "failure" },
          { id: 9, sha: "c3", conclusion: "failure" },
          { id: 8, sha: "c2", conclusion: "cancelled" },
          { id: 7, name: "Console", sha: "c1", conclusion: "success" },
          { id: 6, sha: "c0", conclusion: "success" },
        ],
        logs: { 9: fails(LEASE) + fails(QUEUE) + fails(FLAKY), 11: "" },
        flaky: FLAKY_ISSUES,
        pushed: { "c0..c3": { files: ["src/leasing/lease.ts"], commits: ["c1", "c2", "c3"] } },
      },
      "--branch",
      "main",
    );

    expect(result.out).toBe(
      [
        "range c0..c3 (CI run 9)",
        `reach ${LEASE} (CI run 9)`,
        `unknown ${QUEUE} (CI run 9)`,
        `flaky ${FLAKY} (CI run 9)`,
        "",
      ].join("\n"),
    );
    expect(result.status).toBe(0);
  });

  it("starts the range at the failed commit's parent when no push run before it was green", () => {
    const result = script(
      "ci-triage.mjs",
      {
        runs: [{ id: 9, sha: "c2", conclusion: "failure" }],
        logs: { 9: fails(QUEUE) },
        pushed: { "parentofc2..c2": { files: ["src/core/queue.ts"], commits: ["c2"] } },
      },
      "--branch",
      "main",
    );

    expect(result.out).toBe(`range parentofc2..c2 (CI run 9)\nreach ${QUEUE} (CI run 9)\n`);
  });

  it("prints none when the newest finished push run of every workflow is green", () => {
    const runs = [
      { id: 11, name: "Issue state", event: "issues", sha: "c2", conclusion: "failure" },
      { id: 9, sha: "c2", conclusion: "success" },
      { id: 8, sha: "c1", conclusion: "failure" },
    ];

    expect(script("ci-triage.mjs", { runs, logs: { 11: "" } }, "--branch", "main").out).toBe(
      "none\n",
    );
  });
});

describe("red-main.mjs", { timeout: TIMEOUT }, () => {
  it("says main is green and does nothing when no push run failed", () => {
    const result = script("red-main.mjs", { runs: [{ id: 9, sha: "c2", conclusion: "success" }] });

    expect(result).toEqual({ status: 0, out: "red-main: main is green\n", calls: "" });
  });

  it("reruns the failed jobs of a run's first try, a test the push reaches included, and files nothing", () => {
    const result = script("red-main.mjs", {
      ...BROKEN,
      runs: [{ id: 9, sha: "c2", conclusion: "failure" }, ...BROKEN.runs.slice(1)],
    });

    expect(result).toEqual({
      status: 0,
      out: "red-main: run 9 reran its failed jobs: a first try is always tried again (2 failed)\n",
      calls: "rerun 9\n",
    });
  });

  it("on a second try files only for a test that failed in both tries and has no open flaky-test issue", () => {
    const again = (log: string, before: string): Main => ({
      ...BROKEN,
      logs: { 9: log },
      before: { 9: before },
    });
    const flaky = script("red-main.mjs", again(fails(FLAKY), fails(FLAKY)));
    const other = script("red-main.mjs", again(fails(QUEUE), fails(LEASE)));
    const twice = script("red-main.mjs", again(fails(QUEUE) + fails(LEASE), fails(QUEUE)));
    const job = script("red-main.mjs", again("", ""));
    const newJob = script("red-main.mjs", { ...again("", ""), jobsBefore: ["Unit tests"] });

    for (const nothing of [flaky, other]) {
      expect(nothing).toEqual({
        status: 0,
        out: "red-main: run 9 failed again (attempt 2), but no test failed in both tries outside a flaky-test issue; nothing filed\n",
        calls: "",
      });
    }
    expect(twice.out).toBe("red-main: run 9 filed #77 naming c2\n");
    expect(twice.calls).toContain(`title=main is red: ${QUEUE}\n`);
    expect(twice.calls).not.toContain("rerun");
    expect(job.out).toBe("red-main: run 9 filed #77 naming c2\n");
    expect(job.calls).toContain("title=main is red: job Static checks\n");
    expect(newJob.out).toContain("no test failed in both tries");
  });

  it("files a bug:new naming the commits since green and each failure, and asks for the revert of the one fast-track merge whose diff reaches a failed test", () => {
    const result = script("red-main.mjs", BROKEN);

    expect(result.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened as bug:blocked\n",
    );
    expect(result.calls).toBe(
      [
        `issue title=main is red: ${LEASE}`,
        "body=CI run 9 failed on `main` at c2. The last green run was at c1.",
        "",
        "Pushed since:",
        "",
        "- c2 fix: c2",
        "",
        "Failed, as `ci-triage.mjs --branch main` sorted it (`reach`: the pushed diff touches the test or its directory):",
        "",
        `- reach \`${LEASE}\``,
        `- flaky \`${FLAKY}\``,
        "",
        FOOTER,
        "labels[]=bug:new",
        "revert PR_40",
        "Reverts #40 (c2): CI run 9 on `main` failed right after it, in a test its diff reaches. Bug: #77.",
        "",
        "Prepared by `red-main.mjs` for the fix of #30. The maintainer merges it, or closes it once #77 has a fix.",
        "",
        FOOTER,
        `POST issues/77/comments body=${marker(88, "")}`,
        "PATCH issues/30 state=open",
        "POST issues/30/labels labels[]=bug:blocked",
        "POST issues/30/comments body=Reopened: CI run 9 on `main` failed right after its fix #40 merged. The revert is #88; this bug stays `bug:blocked` until the maintainer merges or closes it.",
        "",
        FOOTER,
        `PATCH issues/comments/600 body=${marker(88, "30")}`,
        "",
      ].join("\n"),
    );
  });

  it.each([
    ["the bug was set ready by the maintainer", { labels: { 30: ["bug:ready"] } }],
    ["the merge was a task's", { merged: { c2: { number: 40, ref: "task/30" } } }],
    ["the commit merged no pull request", { merged: {} }],
    [
      "more than one commit was pushed since green",
      { pushed: { "c1..c2": { files: ["src/leasing/lease.ts"], commits: ["c15", "c2"] } } },
    ],
  ] satisfies [string, Partial<Main>][])(
    "files the bug and prepares no revert when %s",
    (_, change) => {
      const result = script("red-main.mjs", { ...BROKEN, ...change });

      expect(result.out).toMatch(/^red-main: run 9 filed #77 naming (c15, )?c2\n$/);
      expect(result.calls).toContain("labels[]=bug:new");
      expect(result.calls).not.toContain("revert");
    },
  );

  it("files nothing twice: an open issue naming the same green commit and one of the failures is the same breakage", () => {
    const filed = (body: string) => [{ number: 60, title: `main is red: ${LEASE}`, body }];
    const same = script("red-main.mjs", {
      ...BROKEN,
      open: filed(`The last green run was at c1.\n- reach \`${LEASE}\``),
      bugComments: { 60: [marker(88, "30")] },
    });
    const earlier = script("red-main.mjs", {
      ...BROKEN,
      open: filed(`The last green run was at c0.\n- reach \`${LEASE}\``),
    });

    expect(same).toEqual({
      status: 0,
      out: "red-main: run 9 is #60, still open; nothing filed; an earlier run prepared the revert of #40 as #88 and reopened #30; nothing left\n",
      calls: "",
    });
    expect(earlier.out).toContain("filed #77");
  });

  it("says by hand when GitHub refuses the revert, with the bug filed", () => {
    const result = script("red-main.mjs", { ...BROKEN, revertRefused: "gh: merge conflict" });

    expect(result.status).toBe(0);
    expect(result.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 could not be prepared (gh: merge conflict): run red-main again, or revert it by hand\n",
    );
  });

  it("with --dry-run prints what it would do and writes nothing", () => {
    const broken = script("red-main.mjs", BROKEN, "--dry-run");
    const first = script(
      "red-main.mjs",
      { ...BROKEN, runs: [{ id: 9, sha: "c2", conclusion: "failure" }, ...BROKEN.runs.slice(1)] },
      "--dry-run",
    );

    expect(broken).toEqual({
      status: 0,
      out: `red-main: run 9 would file "main is red: ${LEASE}" naming c2, and would prepare a revert of #40 and reopen #30 as bug:blocked\n`,
      calls: "",
    });
    expect(first).toEqual({
      status: 0,
      out: "red-main: run 9 would rerun its failed jobs: a first try is always tried again (2 failed)\n",
      calls: "",
    });
  });

  it("reverts a lone merge whose body closes a fast-track bug, whatever its branch, and reopens that bug", () => {
    const result = script("red-main.mjs", {
      ...BROKEN,
      merged: { c2: { number: 40, ref: "chore/x", body: "Fixes #30 and closes #31." } },
      labels: { 30: ["fast-track"], 31: ["bug:ready"] },
    });

    expect(result.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened as bug:blocked\n",
    );
    expect(result.calls).toContain("PATCH issues/30 state=open\n");
    expect(result.calls).not.toContain("issues/31");
  });

  it("reverts a lone merge that built a fast-track request, and reopens the request off the fast track, never as a bug", () => {
    const result = script("red-main.mjs", {
      ...BROKEN,
      merged: { c2: { number: 40, ref: "change/30", body: "Closes #30" } },
      labels: { 30: ["request:new", "fast-track"] },
    });

    expect(result.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened off the fast track\n",
    );
    expect(result.calls).toContain("PATCH issues/30 state=open\n");
    expect(result.calls).toContain("DELETE issues/30/labels/fast-track");
    expect(result.calls).toContain(
      "The revert is #88; this request is off the fast track and waits for the maintainer.",
    );
    expect(result.calls).not.toContain("bug:blocked");
  });

  it("finishes a request's reopen on a second run, after the first removed its fast-track label and failed to comment", () => {
    const request = {
      ...BROKEN,
      merged: { c2: { number: 40, ref: "change/30", body: "Closes #30" } },
    };
    const failed = script("red-main.mjs", {
      ...request,
      labels: { 30: ["request:new", "fast-track"] },
      refused: ["POST issues/30/comments"],
    });

    expect(failed.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; " +
        "reopening #30 (gh: Server Error (HTTP 502)) off the fast track failed: run red-main again, or do it by hand\n",
    );
    expect(failed.calls).toContain(
      `POST issues/77/comments body=${marker(88, "", "30", "off the fast track")}`,
    );
    expect(failed.calls).toContain("DELETE issues/30/labels/fast-track");
    const second = script("red-main.mjs", {
      ...request,
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      bugComments: { 77: [marker(88, "", "30", "off the fast track")] },
      openIssue: [30],
      labels: { 30: ["request:new"] },
    });
    expect(second.out).toBe(
      "red-main: run 9 is #77, still open; nothing filed; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened off the fast track\n",
    );
    expect(second.calls).toBe(
      "POST issues/30/comments body=Reopened: CI run 9 on `main` failed right after its fix #40 merged. The revert is #88; this request is off the fast track and waits for the maintainer.\n\n" +
        `${FOOTER}\n` +
        `PATCH issues/comments/500 body=${marker(88, "30", "30", "off the fast track")}\n`,
    );
  });

  it("reopens a recorded request off the fast track on a second run, never as bug:blocked, when the request has left the inbox since", () => {
    const second = script("red-main.mjs", {
      ...BROKEN,
      merged: { c2: { number: 40, ref: "change/30", body: "Closes #30" } },
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      bugComments: { 77: [marker(88, "", "30", "off the fast track")] },
      openIssue: [30],
      labels: { 30: ["feature:new"] },
    });

    expect(second.out).toBe(
      "red-main: run 9 is #77, still open; nothing filed; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened off the fast track\n",
    );
    expect(second.calls).toContain(
      "The revert is #88; this request is off the fast track and waits for the maintainer.",
    );
    expect(second.calls).not.toContain("bug:blocked");
  });

  it("records a request as off the fast track, never as bug:blocked, when a second run reopens the bug the same merge closed", () => {
    const both = "as `bug:blocked`, a request off the fast track";
    const second = script("red-main.mjs", {
      ...BROKEN,
      merged: { c2: { number: 40, ref: "bug/30", body: "Closes #30. Closes #31." } },
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      bugComments: { 77: [marker(88, "31", "31", both)] },
      openIssue: [31],
      labels: { 30: ["fast-track"], 31: ["feature:planned"] },
    });

    expect(second.out).toBe(
      "red-main: run 9 is #77, still open; nothing filed; the revert of #40 is ready as #88, for the maintainer to merge; #30, #31 reopened as bug:blocked, a request off the fast track\n",
    );
    expect(second.calls).toContain(
      `PATCH issues/comments/500 body=${marker(88, "31,30", "31", both)}\n`,
    );
    expect(second.calls).not.toContain("issues/31");
  });

  it("names the revert PR when reopening the bug fails, and a second run finishes only the steps left", () => {
    const failed = script("red-main.mjs", { ...BROKEN, refused: ["POST issues/30/labels"] });

    expect(failed.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; " +
        "reopening #30 (gh: Server Error (HTTP 502)) as bug:blocked failed: run red-main again, or do it by hand\n",
    );
    expect(failed.calls).toContain("PATCH issues/30 state=open\n");
    const again = {
      ...BROKEN,
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      bugComments: { 77: [marker(88, "")] },
      openIssue: [30],
    };
    const second = script("red-main.mjs", again);
    expect(second.out).toBe(
      "red-main: run 9 is #77, still open; nothing filed; the revert of #40 is ready as #88, for the maintainer to merge; #30 reopened as bug:blocked\n",
    );
    expect(second.calls).toBe(
      "POST issues/30/labels labels[]=bug:blocked\n" +
        "POST issues/30/comments body=Reopened: CI run 9 on `main` failed right after its fix #40 merged. The revert is #88; this bug stays `bug:blocked` until the maintainer merges or closes it.\n\n" +
        `${FOOTER}\n` +
        `PATCH issues/comments/500 body=${marker(88, "30")}\n`,
    );
  });

  it("says so when recording a reopen fails, and the next run records it without commenting again", () => {
    const failed = script("red-main.mjs", { ...BROKEN, refused: ["PATCH issues/comments/600"] });

    expect(failed.out).toBe(
      "red-main: run 9 filed #77 naming c2; the revert of #40 is ready as #88, for the maintainer to merge; " +
        "recording it on #77 failed (gh: Server Error (HTTP 502)): run red-main again\n",
    );
    expect(failed.calls).toContain("POST issues/30/comments body=Reopened:");
    const second = script("red-main.mjs", {
      ...BROKEN,
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      openIssue: [30],
      labels: { 30: ["fast-track", "bug:blocked"] },
      bugComments: {
        77: [marker(88, "")],
        30: [
          "Reopened: CI run 9 on `main` failed right after its fix #40 merged. The revert is #88.",
        ],
      },
    });
    expect(second.calls).toBe(`PATCH issues/comments/500 body=${marker(88, "30")}\n`);
  });

  it("redoes nothing the maintainer undid: the revert PR closed and the bug moved on, after a run that recorded both steps", () => {
    const result = script("red-main.mjs", {
      ...BROKEN,
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      openPulls: [],
      openIssue: [30],
      labels: { 30: ["fast-track", "bug:ready"] },
      bugComments: { 77: [marker(88, "30")] },
    });
    const forged = script("red-main.mjs", {
      ...BROKEN,
      open: [
        {
          number: 77,
          title: `main is red: ${LEASE}`,
          body: `The last green run was at c1.\n- reach \`${LEASE}\``,
        },
      ],
      bugComments: { 77: [{ body: marker(88, "30"), by: "eve" }] },
    });

    expect(result).toEqual({
      status: 0,
      out: "red-main: run 9 is #77, still open; nothing filed; an earlier run prepared the revert of #40 as #88 and reopened #30; nothing left\n",
      calls: "",
    });
    expect(forged.calls).toContain("revert PR_40");
  });

  it("reports a run whose write failed, goes on with the next run, and exits 1", () => {
    const result = script("red-main.mjs", {
      ...BROKEN,
      runs: [
        { id: 9, sha: "c2", conclusion: "failure" },
        { id: 10, name: "Console", sha: "c2", conclusion: "failure" },
        ...BROKEN.runs.slice(1),
      ],
      logs: { ...BROKEN.logs, 10: fails(QUEUE) },
      pushed: { ...BROKEN.pushed, "parentofc2..c2": { files: [], commits: ["c2"] } },
      refused: ["rerun 9"],
    });

    expect(result).toEqual({
      status: 1,
      out:
        "red-main: run 9 stopped: gh: Server Error (HTTP 502); run red-main again\n" +
        "red-main: run 10 reran its failed jobs: a first try is always tried again (1 failed)\n",
      calls: "rerun 10\n",
    });
  });

  it("writes nothing when agents are paused while it sorts the failures", () => {
    const result = script("red-main.mjs", { ...BROKEN, paused: "on holiday", pausedFromRead: 1 });

    expect(result).toEqual({
      status: 1,
      out: "red-main: agents are paused: on holiday. Resume: gh variable delete AGENTS_PAUSED\n",
      calls: "",
    });
  });

  it("does nothing while agents are paused", () => {
    const result = script("red-main.mjs", { ...BROKEN, paused: "on holiday" });

    expect(result).toEqual({
      status: 1,
      out: "red-main: agents are paused: on holiday. Resume: gh variable delete AGENTS_PAUSED\n",
      calls: "",
    });
  });
});
