import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");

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
});

describe("red-main.mjs", { timeout: TIMEOUT }, () => {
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

  it("does nothing while agents are paused", () => {
    const result = script("red-main.mjs", { ...BROKEN, paused: "on holiday" });

    expect(result).toEqual({
      status: 1,
      out: "red-main: agents are paused: on holiday. Resume: gh variable delete AGENTS_PAUSED\n",
      calls: "",
    });
  });
});
