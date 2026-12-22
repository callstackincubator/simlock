import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

// @ts-expect-error why: a plain script with no types
import { answerTo } from "../.agents/scripts/deliver-step.mjs";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");
const BASE = "b".repeat(40);
const sha = (n: number) => String(n).repeat(40);
const SHAS = (head: string, mergeable = "true", baseRef = "main", stack = "") =>
  `base ${BASE}\nmerge-base ${BASE}\nhead ${head}\nbase-ref ${baseRef}\nmergeable ${mergeable}\ndraft true\nci pending for ${head}\n${stack}`;

const PATHS = mkdtempSync(join(tmpdir(), "deliver-step-findings-"));
// why: the file a reviewer's report names, and the two copies the script keeps of such a file: the
// folder's own name is what it stores, the path is what it prints.
const REPORTED = join(PATHS, "findings.json");
// why: the temporary folder may hold a space, and the script quotes such a path in a command.
const cited = (path: string) => (/\s/.test(path) ? `"${path}"` : path);
const STORE = join(PATHS, "deliver-step");
const KEPT = join(STORE, "9-findings.json").replaceAll("\\", "/");
mkdirSync(STORE);
for (const file of [REPORTED, join(STORE, "9-findings.json"), join(STORE, "8-findings.json")])
  writeFileSync(file, '{"findings":[]}');

interface Given {
  readonly report?: string;
  readonly lenses?: number;
  readonly head?: string;
  readonly mergeable?: string;
  readonly triage?: string;
  readonly baseRef?: string;
  readonly stack?: string;
  readonly shas?: string;
  readonly source?: string;
  readonly decisions?: readonly string[];
  readonly fixes?: readonly string[];
  readonly restart?: boolean;
  readonly flags?: Readonly<Record<string, unknown>>;
}

// why: an agent's output file is its transcript, whose Agent calls are the lens runs.
function transcript(report: string, lenses: number): string {
  const lens = {
    type: "tool_use",
    name: "Agent",
    input: { subagent_type: "code-reviewer" },
  };
  const records = [
    { type: "user", message: { content: "ledger: pr=9 issue=7 stage=review" } },
    ...Array.from({ length: lenses }, () => ({
      type: "assistant",
      message: { content: [lens] },
    })),
    {
      type: "assistant",
      message: { content: [{ type: "text", text: report }] },
    },
  ];
  return records.map((r) => JSON.stringify(r)).join("\n");
}

// why: one delivery of task #7 with nothing read from GitHub: the Status text is carried from one
// step to the next as the PR body would carry it. Each report comes from a file of its own unless
// a case names the file.
function delivery(branch = "task/7", from: { n?: string; pr?: number } = {}) {
  let status = "";
  let files = 0;
  const answer = (given: Given = {}): string => {
    const {
      report,
      lenses,
      head = sha(1),
      mergeable,
      baseRef,
      stack,
      triage = "none\n",
      ...asked
    } = given;
    const raw = report !== undefined && lenses !== undefined ? transcript(report, lenses) : report;
    files += 1;
    const out = answerTo({
      n: from.n ?? "7",
      pr: from.pr ?? null,
      branch,
      status,
      raw: raw ?? null,
      source: `/out/${files}.output`,
      store: STORE,
      projects: [],
      shas: given.shas ?? SHAS(head, mergeable, baseRef, stack),
      triage,
      ...asked,
    });
    status = out.status;
    return out.lines.join("\n");
  };
  // why: the first line of an answer says what it is; a spawn's stage is on its ledger line.
  const next = (given: Given = {}) => {
    const lines = answer(given).split("\n");
    const tag = /stage=(\S+) round=(\S+)/.exec(lines.find((l) => l.startsWith("ledger:")) ?? "");
    const role = lines.find((l) => l.startsWith("role: "))?.slice(6);
    return tag === null ? lines[0] : `spawn: ${role} ${tag[1]} ${tag[2]}`;
  };
  return { answer, next, status: () => status };
}

const ONLINE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const d = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
const line = args.join(" ");
fs.appendFileSync(d + "/calls", line + "\n");
const { head, conclusion, ready } = JSON.parse(fs.readFileSync(d + "/pr.json", "utf8"));
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const body = () => fs.readFileSync(d + "/body", "utf8");
if (line.startsWith("run list")) out([]);
if (line === "api user -q .login") out("me");
if (args[1] === "graphql") {
  const task = (number, subIssues = [], prs = []) => ({
    number, state: "OPEN", body: number === 8 ? "## Depends on\n- #7" : "",
    labels: { nodes: [{ name: number === 10 ? "feature:planned" : "task:ready" }] },
    assignees: { nodes: number === 7 ? [{login:"me"}] : [] },
    subIssues: { nodes: subIssues }, closedByPullRequestsReferences: { nodes: prs }
  });
  out({ data: { repository: {
    i10: task(10, [{number:7},{number:8}]),
    i7: task(7, [], [{number:9,state:"OPEN",isDraft:false}]), i8: task(8)
  } } });
}
const at = args[3].replace("repos/o/r/", "");
const filtered = args.includes("-q");
if (args[2] === "PATCH") { fs.writeFileSync(d + "/body", JSON.parse(fs.readFileSync(args.at(-1), "utf8")).body); out({}); }
if (at === "actions/variables/AGENTS_PAUSED") { process.stderr.write("HTTP 404"); process.exit(1); }
if (at === "issues/8") out({ state: "open", labels: [{ name: "task:ready" }], assignees: [], body: "## Depends on\n- #7" });
if (at === "issues/8/assignees") out({assignees:[{login:"me"}]});
if (at === "issues/8/parent" || at === "issues/7/parent") out({number:10});
if (at === "pulls?head=o:task/8&state=open") out([]);
if (at === "issues/7") out({ labels: [{ name: "task:ready" }] });
if (at === "issues/9") out({ pull_request: {}, body: body() });
if (at === "pulls?head=o:task/7&state=open") {
  const pulls = [{ number: 9, body: body() }];
  if (fs.existsSync(d + "/body-next")) fs.renameSync(d + "/body-next", d + "/body");
  out(pulls);
}
if (at === "pulls/9") out(filtered ? head + " main " + !ready + " true open\n" : { head: { ref: "task/7", sha: head }, base: { ref: "main" } });
if (at.endsWith("/check-runs")) out(conclusion + "\n");
if (at.endsWith("/status") || at.startsWith("stacks?")) out("");
if (at === "actions/runs") out({ workflow_runs: [] });
process.stderr.write("fake gh: unexpected: " + line + "\n");
process.exit(9);
`;

// why: the script against GitHub: a real origin that holds the PR's ref, and a gh that answers
// from files and notes each call.
function online() {
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-online-"));
  const file = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const work = join(dir, "work");
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: existsSync(work) ? work : dir, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main", work);
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
  git("init", "-q", "--bare", join(dir, "origin"));
  git("remote", "add", "origin", join(dir, "origin"));
  git("push", "-q", "origin", "main", "main:refs/pull/9/head");
  const head = git("rev-parse", "main");
  const pr = (conclusion: string) => file("pr.json", JSON.stringify({ head, conclusion }));
  pr("pass");
  file("body", "Closes #7\n\n*Written by an agent.*\n");
  file("calls", "");
  writeFakeCommand(dir, "gh", ONLINE_GH);
  return {
    file,
    head,
    dir,
    ready: () => {
      git("push", "-q", "origin", "main:refs/heads/task/7");
      file("pr.json", JSON.stringify({ head, conclusion: "pass", ready: true }));
    },
    fail: () => pr("fail"),
    calls: () => readFileSync(join(dir, "calls"), "utf8"),
    body: () => readFileSync(join(dir, "body"), "utf8"),
    run: (...args: string[]) =>
      spawnSync(
        process.execPath,
        [join(SCRIPTS, "deliver-step.mjs"), args.includes("--advance") ? "9" : "7", ...args],
        {
          cwd: work,
          encoding: "utf8",
          env: { ...process.env, ...fakeCommandEnv(dir), FAKE_GH_DIR: dir, GH_REPO: "o/r" },
        },
      ),
  };
}

const implementer = (mode: string, rest = "") =>
  `issue: 7  branch: task/7  pr: 9  mode: ${mode}  head: 1111111\nAssessment: complete\ntests: 2/2  cycles: 2/2\n${rest}run: pass  ci: unchecked\n`;
const BUILD = implementer("build");
const AUDIT = implementer("audit", "hardware: none\n");
const FIX = implementer("fix");

interface Review {
  readonly fix?: string;
  readonly rerun?: string;
  readonly assessment?: string;
  readonly needs?: string;
  readonly findings?: string;
  readonly risk?: string;
}
const review = (round: string, commit: string, r: Review = {}) =>
  [
    `PR: #9  Round: ${round}  Kind: full  Commit: ${commit}`,
    `Assessment: ${r.assessment ?? "complete"}`,
    "Spec review: 0 findings (0 blocking)  Code review: 1 findings (1 blocking)  Claims review: skipped",
    `Fix: ${r.fix ?? "none"}`,
    ...(r.risk === undefined ? [] : [`Risk: ${r.risk}`]),
    "Ledger: R1 code, probe fails, open",
    `Spec needs: ${r.needs ?? "none"}`,
    `Rerun: ${r.rerun ?? "none"}`,
    "Why: the fix needs a check",
    `Findings file: ${r.findings ?? REPORTED}`,
  ].join("\n");
const R1_FIX = "R1 code: src/x.ts:12 the lease is freed twice [testing 2] behavior";
const hardware = (result: string, rest = "Lines: 3 pass\nEvidence: none") =>
  `PR: #9  Hardware: ${result}\nRan: e2e/slow-a.test.ts, 4 min, log /tmp/l.log, load 2.1 on 12 cores before the run\n${rest}`;

// why: a delivery that reached a passed round 1 with the audit naming Done when line 3 for the lane.
function reviewed(hardwareLine = "hardware: none\n") {
  const d = delivery();
  d.answer({ report: BUILD });
  d.answer({ report: implementer("audit", hardwareLine) });
  return { ...d, passed: d.next({ report: review("1", sha(1)) }) };
}

// why: the script as the orchestrator runs it, offline: the PR's Status, the pending files and
// the two scripts' output are files in a folder of the case's own.

// why: every step is a node process, and each case walks a delivery of up to twenty steps.
describe("deliver-step.mjs", { timeout: 120_000 }, () => {
  it("refuses a report of another issue or PR and keeps this delivery's state", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    const status = d.status();

    expect(() =>
      d.answer({
        report: BUILD.replace(
          "issue: 7  branch: task/7  pr: 9",
          "issue: 8  branch: task/8  pr: 12",
        ),
      }),
    ).toThrow("the report is #8's (PR #12), not #7's (PR #9)");
    expect(() => d.answer({ report: review("1", sha(1)).replace("PR: #9", "PR: #12") })).toThrow(
      "the report is #7's (PR #12)",
    );
    expect(d.status()).toBe(status);
  });

  it("follows review findings with a fix run and the check its Rerun line names", () => {
    const d = delivery();
    const found = (round: string, n: number, rerun: string) =>
      d.next({
        report: review(round, sha(n), { fix: R1_FIX, rerun }),
        head: sha(n),
      });
    const fixed = (n: number) => d.next({ report: FIX, head: sha(n) });
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });

    expect([
      found("1", 1, "round 2"),
      fixed(2),
      found("2", 2, "fix-check"),
      fixed(3),
      found("fix-check", 3, "none"),
    ]).toEqual([
      "spawn: implementer fix 1",
      "spawn: reviewer review 2",
      "spawn: implementer fix 2",
      "spawn: reviewer review fix-check",
      "park: R1 still open after its fix, past the cap",
    ]);
  });

  it("goes on once with a build or audit that stopped with nothing open, and asks when it does so again", () => {
    const d = delivery();
    const stopped = (mode: string, open = "") => ({
      report: `issue: 7  branch: task/7  pr: 9  mode: ${mode}  head: 1111111\nAssessment: incomplete — the release path\n${open}run: pass  ci: unchecked\n`,
    });
    const build = d.answer(stopped("build"));
    expect(build).toContain("stage=build");
    expect(build).toContain("remaining:\n  the release path");
    expect(d.next(stopped("build"))).toContain("decide: the build reports incomplete");

    const journey = delivery();
    const seen = (what: string) => stopped("build", `observed: ${what}\n`);
    expect(journey.next(seen("queued"))).toBe("spawn: implementer build -");
    expect(journey.next(seen("queued, then released"))).toContain(
      "decide: the build reports incomplete",
    );

    const e = delivery();
    e.answer({ report: BUILD });
    expect(e.next(stopped("audit"))).toBe("spawn: implementer audit -");
    expect(e.next(stopped("audit"))).toContain("decide: the audit reports incomplete");
    const blocked = delivery();
    expect(blocked.next(stopped("build", "open:\n  the emulator image is missing\n"))).toContain(
      "decide: the build reports incomplete",
    );
  });

  it("reads failed runs only when a check of the head failed, and writes a Status only when it changed", () => {
    const g = online();
    const built = g.run("--report", g.file("build", BUILD));
    expect(built.stderr).toBe("");
    expect(built.stdout).toContain("stage=audit");
    expect(g.calls()).not.toMatch(/run list|actions\/runs/);
    expect(g.body()).toContain("Closes #7\n\n### Status\n\nImplement: build done");
    const writes = () => g.calls().split("PATCH").length - 1;
    expect(writes()).toBe(1);

    expect(g.run().stdout).toBe(built.stdout);
    expect(writes()).toBe(1);

    g.fail();
    expect(g.run().stdout).toBe(built.stdout);
    expect(g.calls()).toContain("run list --branch task/7");
  });

  it("starts the next feature task on the ready branch with the original owner plan", () => {
    const g = online();
    const plan = "10000000-0000-4000-8000-000000000001";
    const combined = "10000000-0000-4000-8000-000000000002";
    const { head } = g;
    const quality = {
      head,
      base: head,
      profile: "openai",
      feature: 10,
      plan,
      combined,
      owed: "gate",
    };
    const state = {
      issue: 7,
      pr: 9,
      branch: "task/7",
      commit: head,
      checkedBase: head,
      stacked: true,
      quality,
    };
    g.file("body", "### Status\nState: " + JSON.stringify(state));
    mkdirSync(join(g.dir, "attempts"));
    g.file(
      "attempts/" + plan + ".json",
      JSON.stringify({
        id: plan,
        stage: "owner",
        feature: 10,
        outcome: "plan",
        report: { detail: "preserve leases" },
      }),
    );
    const provider = {
      driverKind: "codex",
      providerInstanceId: "codex",
      constraints: [],
      canRunChildTask: true,
      models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["medium"] }] }],
    };
    const caps = g.file(
      "caps",
      JSON.stringify({ providers: [provider], inheritedProviderInstanceId: "codex" }),
    );
    const advance = () => g.run("--advance", "--state-dir", g.dir, "--json", "--caps", caps);
    g.ready();
    const next = advance();
    expect(next.stderr).toBe("");
    const { issue, action } = JSON.parse(next.stdout);
    expect(issue).toBe(8);
    expect(action.request.task).toContain("base: task/7");
    expect(action.request.task).toContain("preserve leases");
    expect(g.calls()).toContain("POST repos/o/r/issues/8/assignees");
    g.fail();
    expect(advance().status).toBe(1);
  });

  it("goes on from the Status a step wrote while this one was still finding the PR", () => {
    const g = online();
    g.run("--report", g.file("build", BUILD));
    const before = g.body();
    const audited = g.run("--report", g.file("audit", AUDIT));
    expect(audited.stdout).toContain("role: reviewer");
    g.file("body-next", g.body());
    g.file("body", before);

    expect(g.run().stdout).toBe(audited.stdout);
  });

  it("ends a passed review with the commands that are left: the ledger with its rounds, ready, the gate", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({
      report: review("1", sha(1), { fix: R1_FIX, rerun: "fix-check" }),
    });
    d.answer({ report: FIX, head: sha(2) });

    expect(d.answer({ report: review("fix-check", sha(2)), head: sha(2) })).toBe(
      [
        "finish:",
        "1. tick every Done when line in the PR body",
        `2. node .agents/scripts/review-ledger.mjs 9 --issue 7 --findings ${cited(KEPT)} --round 1:${sha(1)} --round fix-check:review:${sha(2)}`,
        "3. gh pr ready 9",
        "4. .agents/scripts/merge-pr.sh 9",
      ].join("\n"),
    );
  });

  it("runs the slow lane for the lines the audit named, a hardware-fix per failed run, and one fix-check over the loop", () => {
    const d = reviewed("hardware: 3\n");
    const evidence = "Lines: 3 fail\nEvidence: boots once: expected 1 to be 2";
    const fixed = implementer(
      "hardware-fix",
      'open:\n  base fails: e2e/slow-b.test.ts "x" at bbb #12\n',
    );

    expect(d.passed).toBe("spawn: hardware-verifier hardware -");
    expect(d.answer({ report: hardware("fail", evidence) })).toContain(
      `mode: hardware-fix\nbase-sha: ${BASE}\nmerge-base: ${BASE}\nhead: ${sha(1)}\nprevious: ${sha(1)}\n` +
        "fixes:\n  boots once: expected 1 to be 2\n" +
        "  load: e2e/slow-a.test.ts, 4 min, log l.log, load 2.1 on 12 cores before the run",
    );
    expect(d.answer({ report: fixed, head: sha(2) })).toContain(
      'lines: 3\nattempt: 2\nknown:\n  e2e/slow-b.test.ts "x" at bbb #12',
    );
    expect(d.answer({ report: hardware("pass"), head: sha(2) })).toContain(
      `round: fix-check\nbase-sha: ${BASE}\nmerge-base: ${BASE}\nhead: ${sha(2)}\nprevious: ${sha(1)}`,
    );
    expect(d.answer({ report: review("fix-check", sha(2)), head: sha(2) })).toContain(
      `--round 1:${sha(1)} --round fix-check:hardware:${sha(2)}\n3. gh pr ready 9\n4. .agents/scripts/merge-pr.sh 9`,
    );
  });
});
