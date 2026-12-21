import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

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
function command(branch = "task/7", pr = "9", opened = false, cwd = process.cwd()) {
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
  const file = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const offline = ["--status-file", join(dir, "status.md"), "--state-dir", join(dir, "pending")];
  offline.push("--branch", branch, "--shas-file", file("shas.txt", SHAS(sha(1))));
  const run = (...args: string[]) => {
    const triage = args.includes("--triage-file")
      ? []
      : ["--triage-file", file("none.txt", "none\n")];
    // why: GitHub knows the PR once it is opened; offline, its Status file says so.
    const known = opened || existsSync(join(dir, "status.md")) ? ["--pr", pr] : [];
    const out = spawnSync(
      process.execPath,
      [join(SCRIPTS, "deliver-step.mjs"), ...args, ...offline, ...triage, ...known],
      { cwd, encoding: "utf8", env: { ...process.env, SIMLOCK_MODEL_PROFILE: "balanced" } },
    );
    return {
      status: out.status,
      stdout: out.stdout.trim(),
      stderr: out.stderr.trim(),
    };
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  return {
    file,
    run,
    seedStatus: (text: string) => writeFileSync(join(dir, "status.md"), text),
    seedPending: (issue: number, text: string) => {
      mkdirSync(join(dir, "pending"), { recursive: true });
      writeFileSync(join(dir, "pending", `${issue}.md`), text);
    },
    status: () => read(join(dir, "status.md")) ?? "",
    pending: (issue: number) => read(join(dir, "pending", `${issue}.md`)),
    kept: join(dir, "pending", "9-findings.json"),
  };
}

// why: every step is a node process, and each case walks a delivery of up to twenty steps.
describe("deliver-step.mjs", { timeout: 120_000 }, () => {
  it("keeps the general assignment in JSON and refuses a late build after the audit", () => {
    const d = command();
    const build = d.file("build", BUILD);
    const audit = d.file("audit", AUDIT);
    const json = JSON.parse(d.run("7", "--report", build, "--json").stdout);
    expect(json.action).toMatchObject({
      agent: "general-purpose",
      role: "implementer",
      model: "sonnet",
    });
    expect(json.action.prompt.join("\n")).toBe(
      d.run("7", "--report", build).stdout.split("prompt:\n")[1],
    );
    expect(d.run("7", "--report", audit).stdout).toContain("role: reviewer");
    const status = d.status();
    expect(d.run("7", "--report", build).stderr).toContain("already consumed");
    expect(d.status()).toBe(status);
  });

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
