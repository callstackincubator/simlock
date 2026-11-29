import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { answerTo } from "../.agents/scripts/deliver-step.mjs";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");
const BASE = "b".repeat(40);
const sha = (n: number) => String(n).repeat(40);
const SHAS = (head: string, mergeable = "true") =>
  `base ${BASE}\nmerge-base ${BASE}\nhead ${head}\nbase-ref main\nmergeable ${mergeable}\ndraft true\nci pending for ${head}\n`;

interface Given {
  readonly report?: string;
  readonly lenses?: number;
  readonly head?: string;
  readonly mergeable?: string;
  readonly triage?: string;
  readonly decisions?: readonly string[];
  readonly fixes?: readonly string[];
  readonly flags?: Readonly<Record<string, unknown>>;
}

// why: an agent's output file is its transcript, whose Agent calls are the lens runs.
function transcript(report: string, lenses: number): string {
  const lens = { type: "tool_use", name: "Agent", input: { subagent_type: "code-reviewer" } };
  const records = [
    { type: "user", message: { content: "ledger: pr=9 issue=7 stage=review" } },
    ...Array.from({ length: lenses }, () => ({ type: "assistant", message: { content: [lens] } })),
    { type: "assistant", message: { content: [{ type: "text", text: report }] } },
  ];
  return records.map((r) => JSON.stringify(r)).join("\n");
}

// why: one delivery of task #7 with nothing read from GitHub: the Status text is carried from one
// step to the next as the PR body would carry it.
function delivery(branch = "task/7") {
  let status = "";
  const answer = (given: Given = {}): string => {
    const { report, lenses, head = sha(1), mergeable, triage = "none\n", ...asked } = given;
    const raw = report !== undefined && lenses !== undefined ? transcript(report, lenses) : report;
    const out = answerTo({
      n: "7",
      branch,
      status,
      raw: raw ?? null,
      shas: SHAS(head, mergeable),
      triage,
      ...asked,
    });
    status = out.status ?? status;
    return out.lines.join("\n");
  };
  // why: the first line of an answer says what it is; a spawn's stage is on its ledger line.
  const next = (given: Given = {}) => {
    const lines = answer(given).split("\n");
    const tag = /stage=(\S+) round=(\S+)/.exec(lines.find((l) => l.startsWith("ledger:")) ?? "");
    return tag === null ? lines[0] : `${lines[0]} ${tag[1]} ${tag[2]}`;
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
}
const review = (round: string, commit: string, r: Review = {}) =>
  [
    `PR: #9  Round: ${round}  Kind: full  Commit: ${commit}`,
    `Assessment: ${r.assessment ?? "complete"}`,
    "Spec review: 0 findings (0 blocking)  Code review: 1 findings (1 blocking)  Claims review: skipped",
    `Fix: ${r.fix ?? "none"}`,
    "Ledger: R1 code, probe fails, open",
    `Spec needs: ${r.needs ?? "none"}`,
    `Rerun: ${r.rerun ?? "none"}`,
    "Why: the fix needs a check",
    "Findings file: /tmp/review-9/findings.json",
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

// why: every step is a node process, and each case walks a delivery of up to twenty steps.
describe("deliver-step.mjs", { timeout: 120_000 }, () => {
  it("prints, for every stage it starts, a prompt the tool guard accepts", () => {
    const guard = (stdout: string) => {
      const lines = stdout.split("\n");
      const at = lines.indexOf("prompt:");
      const input = {
        subagent_type: lines[0]?.replace("spawn: ", ""),
        description: lines[1]?.replace("description: ", ""),
        prompt: lines.slice(at + 1).join("\n"),
        run_in_background: true,
      };
      const out = spawnSync(process.execPath, [join(SCRIPTS, "tool-guard.mjs")], {
        input: JSON.stringify({ tool_name: "Agent", tool_input: input }),
        encoding: "utf8",
      });
      return `${lines[at + 1]} -> ${out.status === 0 ? "accepted" : out.stderr.trim()}`;
    };
    const d = delivery();
    const refactor = delivery("refactor/7");
    const again = implementer("build", "remaining:\n  B2: a second lease is refused\n");

    expect(
      [
        d.answer(),
        refactor.answer(),
        d.answer({ report: again.replace("cycles: 2/2", "cycles: 1/2") }),
        d.answer({ report: BUILD }),
        d.answer({ report: implementer("audit", "hardware: 3\n") }),
        d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }) }),
        d.answer({ report: FIX, head: sha(2) }),
        d.answer({ report: review("2", sha(2)), head: sha(2) }),
        d.answer({ report: hardware("fail", "Lines: 3 fail\nEvidence: boots: expected 1") }),
        d.answer({ report: implementer("hardware-fix"), head: sha(3) }),
        d.answer({ report: hardware("pass"), head: sha(3) }),
      ].map(guard),
    ).toEqual([
      "ledger: pr=- issue=7 stage=build round=- role=implementer lens=- -> accepted",
      "ledger: pr=- issue=7 stage=build round=- role=implementer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=build round=- role=implementer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=audit round=- role=implementer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=review round=1 role=reviewer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=fix round=1 role=implementer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=review round=2 role=reviewer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=hardware round=- role=hardware-verifier lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=hardware-fix round=- role=implementer lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=hardware round=- role=hardware-verifier lens=- -> accepted",
      "ledger: pr=9 issue=7 stage=review round=fix-check role=reviewer lens=- -> accepted",
    ]);
  });

  it("writes each prompt whole: the SHAs pr-shas.sh printed, the findings, the ledger and what the last report left", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });

    expect(d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }) })).toBe(
      [
        "spawn: implementer",
        "description: #7 implement fix",
        "prompt:",
        "ledger: pr=9 issue=7 stage=fix round=1 role=implementer lens=-",
        "issue: 7",
        "branch: task/7",
        "pr: 9",
        "mode: fix",
        `base-sha: ${BASE}`,
        `merge-base: ${BASE}`,
        `head: ${sha(1)}`,
        `previous: ${sha(1)}`,
        "findings: /tmp/review-9/findings.json",
        "fixes:",
        `  ${R1_FIX}`,
        "resolution-ledger:",
        "  R1 code, probe fails, open",
      ].join("\n"),
    );
    expect(d.answer({ report: FIX, head: sha(2) })).toBe(
      [
        "spawn: reviewer",
        "description: #7 review r2",
        "prompt:",
        "ledger: pr=9 issue=7 stage=review round=2 role=reviewer lens=-",
        "issue: 7",
        "branch: task/7",
        "pr: 9",
        "round: 2",
        `base-sha: ${BASE}`,
        `merge-base: ${BASE}`,
        `head: ${sha(2)}`,
        `previous: ${sha(1)}`,
        "findings: /tmp/review-9/findings.json",
        "resolution-ledger:",
        "  R1 code, probe fails, open",
      ].join("\n"),
    );
  });

  it("builds again only while a report lists remaining lines and built a cycle, then audits", () => {
    const d = delivery();
    const short = implementer("build", "remaining:\n  B2: a second lease is refused\n");

    expect(d.answer({ report: short.replace("cycles: 2/2", "cycles: 1/2") })).toContain(
      "mode: build\nremaining:\n  B2: a second lease is refused",
    );
    expect(
      d.next({ report: short.replace("cycles: 2/2", "cycles: 1/2").replace("1111111", "2222222") }),
    ).toBe("spawn: implementer audit -");
  });

  it("starts a refactor in its own mode and reviews it with no audit", () => {
    const d = delivery("refactor/7");

    expect(d.answer()).toContain("mode: refactor");
    expect(d.next({ report: implementer("refactor") })).toBe("spawn: reviewer review 1");
  });

  it.each<[string, Given, string]>([
    [
      "a failure ci-triage calls reach",
      { triage: "reach src/a.test.ts > frees (CI run 5)\n" },
      "  ci: src/a.test.ts > frees (CI run 5)",
    ],
    [
      "a failed job, with its log lines",
      { triage: "reach job Lint (CI run 5)\n  src/a.ts:3 x\n" },
      "  ci: job Lint (CI run 5)\n  ci:   src/a.ts:3 x",
    ],
    ["a branch GitHub cannot merge", { mergeable: "false" }, "  stack: merge origin/main"],
  ])("sends %s to a fix run before round 1", (_name, given, fixes) => {
    const d = delivery();
    d.answer({ report: BUILD });

    expect(d.answer({ report: AUDIT, ...given }).split("fixes:\n")[1]).toBe(fixes);
    expect(d.next({ report: FIX, head: sha(2) })).toBe("spawn: reviewer review 1");
  });

  it.each([
    [
      "stale",
      "stale: run 5 is aaaaaaa, head is 1111111; checks for the head are pending\nreach src/a.test.ts > frees (CI run 5)\n",
    ],
    ["flaky", "flaky src/a.test.ts > frees (CI run 5)\nrerun 5\n"],
    ["unknown, the first time", "unknown src/a.test.ts > frees (CI run 5)\nrerun 5\n"],
  ])("starts no fix run for a CI failure that is %s", (_name, triage) => {
    const d = delivery();
    d.answer({ report: BUILD });

    expect(d.next({ report: AUDIT, triage })).toBe("spawn: reviewer review 1");
  });

  it("sends an unknown CI failure to the fix run when it is red at a second step", () => {
    const d = delivery();
    const triage = "unknown src/a.test.ts > frees (CI run 5)\nrerun 5\n";
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT, triage });

    expect(d.answer({ report: review("1", sha(1)), triage })).toContain(
      "mode: fix\n" +
        `base-sha: ${BASE}\nmerge-base: ${BASE}\nhead: ${sha(1)}\nprevious: ${sha(1)}\n` +
        "findings: /tmp/review-9/findings.json\nfixes:\n  ci: src/a.test.ts > frees (CI run 5)",
    );
  });

  it("follows review findings with a fix run and the check its Rerun line names, then parks past one extension", () => {
    const d = delivery();
    const found = (round: string, n: number, rerun: string) =>
      d.next({ report: review(round, sha(n), { fix: R1_FIX, rerun }), head: sha(n) });
    const fixed = (n: number) => d.next({ report: FIX, head: sha(n) });
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });

    expect([
      found("1", 1, "round 2"),
      fixed(2),
      found("2", 2, "fix-check"),
      fixed(3),
      found("fix-check", 3, "none"),
      fixed(4),
      found("fix-check", 4, "none"),
    ]).toEqual([
      "spawn: implementer fix 1",
      "spawn: reviewer review 2",
      "spawn: implementer fix 2",
      "spawn: reviewer review fix-check",
      "spawn: implementer fix fix-check",
      "spawn: reviewer review fix-check",
      "park: 1 blocking findings open after the last check",
    ]);
  });

  it("takes no extension past the first fix-check while a Spec needs is open", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "fix-check" }) });
    d.answer({ report: FIX, head: sha(2) });
    const open = { fix: R1_FIX, needs: "whether a freed lease may be renewed" };

    expect(d.answer({ report: review("fix-check", sha(2), open), head: sha(2) })).toBe(
      "decide: whether a freed lease may be renewed",
    );
    expect(
      d.next({ report: review("fix-check", sha(2), open), head: sha(2), decisions: ["no"] }),
    ).toBe("park: 2 blocking findings open after the last check");
  });

  it.each([
    ["round 1", "1"],
    ["round 2", "2"],
  ])(
    "runs a %s that reported incomplete with no lens started once more, and parks when that is incomplete too",
    (_name, round) => {
      const d = delivery();
      const incomplete = review(round, sha(1), { assessment: "incomplete — I ran no lenses" });
      d.answer({ report: BUILD });
      d.answer({ report: AUDIT });
      if (round === "2") {
        d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }) });
        d.answer({ report: FIX });
      }

      expect(d.next({ report: incomplete, lenses: 0 })).toBe(`spawn: reviewer review ${round}`);
      expect(d.next({ report: `${incomplete}\nagain`, lenses: 0 })).toBe(
        `park: review round ${round} is incomplete: incomplete — I ran no lenses`,
      );
    },
  );

  it.each([
    ["started a lens", { lenses: 2 }, "1"],
    ["came as text, its lens runs unknown", {}, "1"],
    ["is a fix-check", { lenses: 0 }, "fix-check"],
  ])("parks an incomplete review that %s", (_name, given, round) => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    const report = review(round, sha(1), { assessment: "incomplete — the build failed" });

    expect(d.next({ report, ...given })).toMatch(/^park: review .* is incomplete/);
  });

  it("asks for a decision on a spec need, and has the choice built before the next check", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    const audit = implementer("audit", "open:\n  spec needs: what a drained worker answers\n");

    expect(d.answer({ report: audit })).toBe("decide: spec needs: what a drained worker answers");
    expect(d.answer({ report: audit, decisions: ["it answers UNKNOWN_MODEL"] })).toContain(
      "mode: fix\ndecision: it answers UNKNOWN_MODEL\n" +
        `base-sha: ${BASE}\nmerge-base: ${BASE}\nhead: ${sha(1)}\n` +
        "fixes:\n  spec: what a drained worker answers",
    );
    expect(d.next({ report: FIX })).toBe("spawn: reviewer review 1");
  });

  it("ends a passed review with the commands that are left: the ledger with its rounds, ready, the gate", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "fix-check" }) });
    d.answer({ report: FIX, head: sha(2) });

    expect(d.answer({ report: review("fix-check", sha(2)), head: sha(2) })).toBe(
      [
        "finish:",
        "1. tick every Done when line in the PR body",
        `2. node .agents/scripts/review-ledger.mjs 9 --issue 7 --findings /tmp/review-9/findings.json --round 1:${sha(1)} --round fix-check:review:${sha(2)}`,
        "3. gh pr ready 9",
        "4. .agents/scripts/merge-pr.sh 9",
      ].join("\n"),
    );
  });

  it("leaves a stacked PR in its stack, and a refactor's ledger without a spec review", () => {
    const stacked = delivery();
    stacked.answer({ report: BUILD, flags: { stacked: true } });
    stacked.answer({ report: AUDIT });
    const refactor = delivery("refactor/7");
    refactor.answer({ report: implementer("refactor").replace("task/7", "refactor/7") });

    expect(
      stacked
        .answer({ report: review("1", sha(1)) })
        .split("\n")
        .at(-1),
    ).toBe("4. the PR waits in its feature's stack: no gate");
    expect(refactor.answer({ report: review("1", sha(1)) })).toContain(
      `--round 1:${sha(1)} --skipped spec\n`,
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
        "  load: e2e/slow-a.test.ts, 4 min, log /tmp/l.log, load 2.1 on 12 cores before the run",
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

  it.each([
    ["is busy", hardware("busy (pid 41)"), "park: needs-hardware: the lane is busy (pid 41)"],
    [
      "cannot run",
      hardware("unavailable (no iOS runtime)"),
      "park: needs-hardware: the lane is unavailable (no iOS runtime)",
    ],
  ])("readies the PR with needs-hardware and parks when the lane %s", (_name, report, parked) => {
    const d = reviewed("hardware: 3\n");

    expect(d.answer({ report }).split("\n").slice(3)).toEqual([
      "3. gh pr ready 9",
      "4. gh pr edit 9 --add-label needs-hardware",
      parked,
    ]);
  });

  it("parks when the lane is off for the run, after six failed lane runs, and on a line only a known failing test covers", () => {
    const off = delivery();
    off.answer({ report: BUILD, flags: { noHardware: true } });
    off.answer({ report: implementer("audit", "hardware: 3\n") });
    const failing = reviewed("hardware: 3\n");
    const failures = Array.from({ length: 6 }, (_, i) => {
      const out = failing.next({ report: hardware("fail", `Lines: 3 fail\nEvidence: run ${i}`) });
      failing.answer({ report: implementer("hardware-fix", `fixes:\n  run ${i}\n`) });
      return out;
    });
    const known = reviewed("hardware: 3\n");
    known.answer({ report: hardware("fail", "Lines: 3 fail\nEvidence: x") });
    known.answer({
      report: implementer("hardware-fix", "open:\n  base fails: e2e/slow-b.test.ts\n"),
    });

    expect(
      off
        .answer({ report: review("1", sha(1)) })
        .split("\n")
        .at(-1),
    ).toBe("park: needs-hardware: the run has the slow lane off");
    expect(failures.at(-1)).toBe("park: the slow lane failed 6 times");
    expect(
      known.next({ report: hardware("pass", "Lines: 3 not covered (known)\nEvidence: none") }),
    ).toBe(
      "park: a Done when line is unproven, its test fails without the PR: 3 not covered (known)",
    );
  });

  it("answers the gate: merged, a rerun and the gate again, one fix run for red CI, then a park", () => {
    const d = reviewed();
    const red = "not merged: CI not green on PR #9: fail Unit tests;";
    const unknown = "unknown src/a.test.ts > frees (CI run 5)\nrerun 5\n";

    expect([
      d.next({ report: `${red}\n`, triage: unknown }),
      d.next({ report: `${red}\nsecond`, triage: unknown }),
      d.next({ report: FIX, head: sha(2) }),
      d.next({ report: review("fix-check", sha(2)), head: sha(2) }),
      d.next({ report: `${red}\nthird`, head: sha(2) }),
    ]).toEqual([
      "gate: .agents/scripts/merge-pr.sh 9",
      "spawn: implementer fix 1",
      "spawn: reviewer review fix-check",
      "finish:",
      `park: ${red}`,
    ]);
    expect(reviewed().next({ report: "merge-pr: #9 pending 1 check(s)\nmerged #9\n" })).toBe(
      "done: merged #9",
    );
  });

  it.each([
    ["a conflict", "not merged: GitHub reports PR #9 as not mergeable", "spawn: implementer fix 1"],
    [
      "a fast-track hold",
      "not merged: PR #9 is held by the fast track (above)",
      "park: not merged: PR #9 is held by the fast track (above)",
    ],
  ])("answers %s at the gate", (_name, report, expected) => {
    expect(reviewed().next({ report })).toBe(expected);
  });

  it("starts a fix run the orchestrator asks for with --fix, and checks it", () => {
    const d = reviewed();

    expect(d.answer({ fixes: ["donewhen: the website build was never run"] })).toContain(
      "fixes:\n  donewhen: the website build was never run",
    );
    expect(d.next({ report: FIX, head: sha(2) })).toBe("spawn: reviewer review fix-check");
  });

  it("gives the same answer and counts nothing twice when a report is given again", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    const report = review("1", sha(1), { fix: R1_FIX, rerun: "round 2" });
    const first = d.answer({ report });
    const status = d.status();

    expect(d.answer({ report })).toBe(first);
    expect(d.answer()).toBe(first);
    expect(d.status()).toBe(status);
  });

  it("keeps in Status two lines for a reader, the open Fix and Ledger lines and one State line", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({ report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }) });

    expect(
      d
        .status()
        .split("\n")
        .map((l) => l.replace(/^State: .*/, "State: {}")),
    ).toEqual([
      "Implement: audit done  Review: round 1 at 1111111, 1 fixes open  Hardware: n/a  Gate: not run",
      "Next: implement fix, then round 2",
      "Fix:",
      `- ${R1_FIX}`,
      "Ledger:",
      "- R1 code, probe fails, open",
      "State: {}",
    ]);
  });

  it("reads a report that came HTML-escaped inside a code fence, and refuses one with no block", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    const escaped = `Done.\n\n\`\`\`\n${review("1", sha(1), { fix: "R1 code: a -&gt; b", rerun: "fix-check" })}\n\`\`\``;

    expect(d.answer({ report: escaped })).toContain("fixes:\n  R1 code: a -> b");
    expect(() => d.answer({ report: "The work is done." })).toThrow(
      "the report holds no report block: ask the agent for it with SendMessage",
    );
  });

  it("as a command, reads the Status, the report and the scripts' output from files, and writes the Status back", () => {
    const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    const run = (...args: string[]) => {
      const offline = ["--status-file", join(dir, "status.md"), "--branch", "task/7"];
      const out = spawnSync(
        process.execPath,
        [join(SCRIPTS, "deliver-step.mjs"), ...args, ...offline],
        { encoding: "utf8" },
      );
      return { status: out.status, stdout: out.stdout.trim(), stderr: out.stderr.trim() };
    };
    const inputs = [
      "--shas-file",
      file("shas.txt", SHAS(sha(1))),
      "--triage-file",
      file("t", "none"),
    ];

    expect(run("7", "--base", "task/6").stdout.split("\n").slice(3)).toEqual([
      "ledger: pr=- issue=7 stage=build round=- role=implementer lens=-",
      "issue: 7",
      "branch: task/7",
      "mode: build",
      "base: task/6",
    ]);
    expect(
      run("7", "--report", file("build.txt", BUILD), "--base", "task/6", ...inputs),
    ).toMatchObject({
      status: 0,
      stdout: expect.stringContaining(`mode: audit\nbase-sha: ${BASE}`),
    });
    expect(readFileSync(join(dir, "status.md"), "utf8")).toContain('"stacked":true');
    expect(run("7", ...inputs).stdout).toContain("mode: audit");
    expect(run("7", "--report", file("none.txt", "All done."))).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "deliver-step: the report holds no report block: ask the agent for it with SendMessage",
    });
    expect(run("task-7")).toMatchObject({ status: 2, stdout: "" });
  });
});
