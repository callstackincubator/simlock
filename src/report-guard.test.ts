import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "report-guard.mjs",
);

const REVIEWS =
  "Spec review: 1 findings (0 blocking)  Code review: 2 findings (1 blocking)  Claims review: skipped";
const CWD = mkdtempSync(join(tmpdir(), "report-guard-"));
writeFileSync(join(CWD, "findings.json"), '{"findings": []}');
const REVIEWER = `PR: #456  Round: 2  Kind: full  Commit: abc\nAssessment: complete\nRisk: routine — x\n${REVIEWS}\nFix: none\nRerun: none\nFindings file: findings.json`;

function stop(agentType: string, lastMessage: string, extra: object = {}): string {
  return execFileSync("node", [SCRIPT], {
    input: JSON.stringify({
      agent_type: agentType,
      last_assistant_message: lastMessage,
      cwd: CWD,
      ...extra,
    }),
    encoding: "utf8",
  });
}

interface Spawn {
  readonly type?: string;
  readonly role: string;
}

// why: a reviewer run as Claude Code records it: its prompt, then one assistant line per tool
// call, an Agent call for each agent it started, and a user line for each time it was sent back.
function reviewerRun(
  round: string,
  spawns: readonly Spawn[],
  sentBack: readonly string[] = [],
  extra = "",
) {
  const tag = (role: string) =>
    `ledger: pr=90 issue=77 stage=review round=${round} role=${role} lens=-`;
  const use = (name: string, input: object) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t", name, input }] },
  });
  const lines = [
    { type: "user", message: { content: `${tag("reviewer")}\npr: 90\nround: ${round}${extra}` } },
    use("Bash", { command: ".agents/scripts/review-inputs.sh 90" }),
    ...spawns.map((s) =>
      use("Agent", {
        ...(s.type !== undefined && { subagent_type: s.type }),
        prompt: `${tag(s.role)}\ninputs: /tmp/review-90`,
      }),
    ),
    ...sentBack.map((reason) => ({
      type: "user",
      message: { content: [{ type: "text", text: `Stop hook feedback:\n${reason}` }] },
    })),
  ];
  const file = join(mkdtempSync(join(tmpdir(), "report-guard-run-")), "agent-a1.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return { agent_id: "a1", agent_transcript_path: file };
}

const SKIPPED = "Spec review: skipped  Code review: skipped  Claims review: skipped";
// why: the reports of three replayed deliveries (2026-11-28), cut to the lines the guard reads:
// before-2 #77 and after-1 #103 said incomplete and parked; before-1's PR #1862 said complete.
const NO_LENS = {
  "before-2 #77, round 1, incomplete": [
    "1",
    `PR: #90  Round: 1  Kind: full  Commit: 3f808e6\nAssessment: incomplete — I ran no lenses and did no probes of the spec.\nRisk: routine — I did not spawn the spec, code or claims lenses. This is an author self-check.\nSpec review: skipped  Code review: skipped  Claims review: 1 findings (1 blocking)\nRerun: fix-check\nFindings file: findings.json`,
  ],
  "after-1 #103, round 2, incomplete": [
    "2",
    `PR: #117  Round: 2  Kind: code  Commit: 3b29089\nAssessment: incomplete — I spawned no lens agents. The coordinator read previous..head itself.\nRisk: high\nSpec review: skipped  Code review: 0 findings (0 blocking)  Claims review: skipped\nFix: none\nRerun: none\nFindings file: findings.json`,
  ],
  "PR #1862, round 1, complete": [
    "1",
    `PR: #65  Round: 1  Kind: full  Commit: 1596046\nAssessment: complete. I did the review myself, with no lens subagents, so this is a self-check.\nRisk: routine. No lenses ran.\nSpec review: 0 findings (0 blocking)  Code review: 0 findings (0 blocking)  Claims review: 1 findings (1 blocking)\nRerun: fix-check\nFindings file: findings.json`,
  ],
} as const;

describe("report-guard.mjs", () => {
  it("requires explicit review coverage but lets incomplete work stop honestly", () => {
    const report = REVIEWER.replace("Assessment: complete\n", "");
    expect(JSON.parse(stop("reviewer", report)).reason).toContain("Assessment");
    expect(
      stop(
        "reviewer",
        report
          .replace("Risk:", "Assessment: incomplete — budget exhausted\nRisk:")
          .replace("Findings file: findings.json", "Findings file:"),
      ),
    ).toBe("");
  });

  it("lets each stage agent stop once its last message holds its report block", () => {
    expect(
      stop("implementer", "```\nissue: 438  branch: task/438  pr: 456  mode: green\n```"),
    ).toBe("");
    expect(stop("reviewer", REVIEWER)).toBe("");
    expect(stop("hardware-verifier", "PR: #456  Hardware: pass\nRan: e2e/x.test.ts")).toBe("");
  });

  it("blocks a stage agent that stops with an interim message instead of its report", () => {
    const output = stop(
      "implementer",
      "Four agents are killing the mutants. I'm waiting for them.",
    );

    expect(JSON.parse(output)).toMatchObject({ decision: "block" });
    expect(JSON.parse(output).reason).toContain("report block");
  });

  it("blocks an implementer's audit report that has no audit line, and lets one with it stop", () => {
    const head =
      "issue: 472  branch: task/472  pr: 497  mode: audit  head: 9d78eb95\ntests: 49/49\n";

    expect(
      JSON.parse(stop("implementer", `${head}fixes:\n  a -> found 1 fixed 1\n`)).reason,
    ).toContain("no `audit:` line");
    expect(
      stop("implementer", `${head}audit: stale 0  replaced 0  donewhen 5/5  probed 4/4\n`),
    ).toBe("");
  });

  it("blocks an audit that probed fewer tests than it added or changed, or gives no count", () => {
    const head =
      "issue: 472  branch: task/472  pr: 497  mode: audit  head: 9d78eb95\ntests: 49/49\n";

    expect(
      JSON.parse(
        stop("implementer", `${head}audit: stale 0  replaced 0  donewhen 5/5  probed 1/4\n`),
      ).reason,
    ).toContain("probed 1 of 4");
    expect(
      JSON.parse(stop("implementer", `${head}audit: stale 0  replaced 0  donewhen 5/5\n`)).reason,
    ).toContain("no `probed` count");
    expect(
      stop("implementer", `${head}audit: stale 0  replaced 0  donewhen 5/5  probed 0/0\n`),
    ).toBe("");
  });

  it("blocks a reviewer whose block belongs to another agent, and lets any other agent stop", () => {
    expect(JSON.parse(stop("reviewer", "PR: #456  Hardware: pass"))).toMatchObject({
      decision: "block",
    });
    expect(stop("Explore", "src/a.ts:12")).toBe("");
  });

  it("blocks an implementer whose cycles fall short without remaining lines or a spec needs", () => {
    const head = "issue: 966  branch: task/966  pr: 975  mode: build  head: 9d78eb95\n";

    expect(
      JSON.parse(stop("implementer", `${head}tests: 4/9  cycles: 4/9\nremaining: none\n`)).reason,
    ).toContain("list the 5 Tests lines not built");
    expect(
      JSON.parse(stop("implementer", `${head}cycles: 7/9\nremaining:\n  a\n`)).reason,
    ).toContain("list the 2 Tests lines");
    expect(stop("implementer", `${head}cycles: 7/9\nremaining:\n  a\n  b\n`)).toBe("");
    expect(
      stop("implementer", `${head}cycles: 4/9\nremaining: none\nopen:\n  spec needs: the bound\n`),
    ).toBe("");
    expect(
      stop("implementer", `${head}Assessment: incomplete — out of context\ncycles: 4/9\n`),
    ).toBe("");
  });

  it("blocks an audit whose donewhen or covered count falls short without an open line each", () => {
    const head = "issue: 966  branch: task/966  pr: 975  mode: audit  head: 9d78eb95\ntests: 9/9\n";
    const audit = (counts: string) => `${head}audit: stale 0  replaced 0  ${counts}  probed 2/2\n`;

    expect(JSON.parse(stop("implementer", audit("donewhen 4/6"))).reason).toContain(
      "`donewhen 4/6`",
    );
    expect(
      JSON.parse(stop("implementer", `${audit("donewhen 6/6  covered 3/5")}open:\n  x\n`)).reason,
    ).toContain("`covered 3/5`");
    expect(stop("implementer", `${audit("donewhen 5/6")}open:\n  line 3: needs the lane\n`)).toBe(
      "",
    );
  });

  it.each(Object.entries(NO_LENS))(
    "sends back the report of %s, whose run started no lens",
    (_, [round, report]) => {
      const answer = JSON.parse(stop("reviewer", report, reviewerRun(round, [])));

      expect(answer.decision).toBe("block");
      expect(answer.reason).toContain(
        `Round ${round} ran no lens: spawn the lenses this round owes`,
      );
    },
  );

  it("lets a round 1 or 2 stop once its run started a lens, by agent type or by the tag's role", () => {
    const [round, report] = NO_LENS["PR #1862, round 1, complete"];

    expect(
      stop("reviewer", report, reviewerRun(round, [{ type: "claims-reviewer", role: "claims" }])),
    ).toBe("");
    expect(stop("reviewer", report, reviewerRun(round, [{ role: "code" }]))).toBe("");
    expect(
      JSON.parse(stop("reviewer", report, reviewerRun(round, [{ type: "Explore", role: "-" }])))
        .reason,
    ).toContain("ran no lens");
  });

  it("lets a round 1 or 2 stop once its run started a lens agent whose tag names no lens role", () => {
    const [round, report] = NO_LENS["PR #1862, round 1, complete"];

    expect(
      stop("reviewer", report, reviewerRun(round, [{ type: "code-reviewer", role: "-" }])),
    ).toBe("");
  });

  it("lets a self-check stop when the prompt prohibits sub-agents, and only then", () => {
    const [round, report] = NO_LENS["PR #1862, round 1, complete"];
    const banned = reviewerRun(round, [], [], "\nThe user prohibits sub-agents in this review.");

    expect(stop("reviewer", report, banned)).toBe("");
    expect(
      JSON.parse(stop("reviewer", report.replace("self-check", "review"), banned)).reason,
    ).toContain("ran no lens");
    expect(
      JSON.parse(
        stop("reviewer", report, reviewerRun(round, [], [], "\nno lens agents ran last time")),
      ).reason,
    ).toContain("ran no lens");
  });

  it("lets a fix-check that started no lens stop, as REVIEW.md lets a mechanical one", () => {
    const report = `PR: #65  Round: fix-check  Kind: fix-check  Commit: 79cb205\nAssessment: complete\nRisk: routine. The fix touches only a doc comment, so no lens ran; verified by: coordinator.\n${SKIPPED}\nFix: none\nRerun: none\nFindings file: findings.json`;

    expect(stop("reviewer", report, reviewerRun("fix-check", []))).toBe("");
  });

  it("sends a no-lens round back once when it says incomplete, and every time it says complete", () => {
    const [round, incomplete] = NO_LENS["before-2 #77, round 1, incomplete"];
    const [, complete] = NO_LENS["PR #1862, round 1, complete"];
    const first = JSON.parse(stop("reviewer", incomplete, reviewerRun(round, []))).reason as string;
    const again = reviewerRun(round, [], [first]);

    expect(stop("reviewer", incomplete, again)).toBe("");
    expect(JSON.parse(stop("reviewer", complete, again)).reason).toContain("ran no lens");
  });

  it("judges no lenses when the run's transcript cannot be read", () => {
    const [, report] = NO_LENS["PR #1862, round 1, complete"];

    expect(
      stop("reviewer", report, { agent_id: "a1", agent_transcript_path: "/no/such.jsonl" }),
    ).toBe("");
    expect(stop("reviewer", report, { agent_id: "a1", transcript_path: "/no/session.jsonl" })).toBe(
      "",
    );
  });

  // why: the shapes that were sent back for words after the value (transcripts, 2026-11).
  it.each([
    [
      "words after Rerun",
      REVIEWER.replace("Rerun: none", "Rerun: none (every finding is fixed and verified)"),
    ],
    [
      "a reason after Rerun",
      REVIEWER.replace("Rerun: none", "Rerun: fix-check — R3's fix touches a comment"),
    ],
    ["a full stop after Rerun", REVIEWER.replace("Rerun: none", "Rerun: round 2.")],
    [
      "words after a count",
      REVIEWER.replace("2 findings (1 blocking)", "2 findings (1 blocking), both fixed"),
    ],
    [
      "words in the bracket after the blocking count",
      REVIEWER.replace(
        "2 findings (1 blocking)",
        "2 findings (1 blocking after synthesis, 1 duplicate of R3)",
      ),
    ],
    ["words after skipped", REVIEWER.replace("review: skipped", "review: skipped (no issue)")],
    [
      "words after the findings file",
      REVIEWER.replace("findings.json", "findings.json (unchanged; no new entries)"),
    ],
    ["the findings file in backticks", REVIEWER.replace("findings.json", "`findings.json`.")],
    [
      "no findings file and an incomplete assessment",
      REVIEWER.replace(
        "Assessment: complete",
        "Assessment: incomplete — no lens could start",
      ).replace("findings.json", "none written (no findings; n/a)"),
    ],
    [
      "no findings file on a round 2 that found nothing",
      REVIEWER.replace(
        REVIEWS,
        SKIPPED.replace("Code review: skipped", "Code review: 0 findings (0 blocking)"),
      ).replace("findings.json", "none (no new findings; the earlier rounds' file stands)"),
    ],
    [
      "no findings file on a fix-check that found nothing",
      REVIEWER.replace("Round: 2", "Round: fix-check")
        .replace(REVIEWS, SKIPPED)
        .replace("findings.json", "not written"),
    ],
  ])("lets a reviewer report with %s stop", (_, report) => {
    expect(stop("reviewer", report)).toBe("");
  });

  it.each([
    ["Rerun: nonexistent", REVIEWER.replace("Rerun: none", "Rerun: nonexistent"), "`Rerun:` line"],
    [
      "a count with no blocking part",
      REVIEWER.replace("2 findings (1 blocking)", "2 findings"),
      "`Code review:`",
    ],
    [
      "no findings file and a complete assessment",
      REVIEWER.replace("findings.json", "none written (no findings)"),
      "`Findings file:`",
    ],
    [
      "no findings file on a round 1 that found nothing",
      REVIEWER.replace("Round: 2", "Round: 1")
        .replace(REVIEWS, SKIPPED)
        .replace("findings.json", "none"),
      "`Findings file:`",
    ],
    [
      "no findings file on a fix-check that found one",
      REVIEWER.replace("Round: 2", "Round: fix-check")
        .replace(
          REVIEWS,
          SKIPPED.replace("Claims review: skipped", "Claims review: 1 findings (0 blocking)"),
        )
        .replace("findings.json", "none"),
      "`Findings file:`",
    ],
    [
      "a findings path not on disk and an incomplete assessment",
      REVIEWER.replace("Assessment: complete", "Assessment: incomplete — x").replace(
        "findings.json",
        "/tmp/review-1/gone.json (unchanged)",
      ),
      "`Findings file:`",
    ],
  ])("still blocks a reviewer report with %s", (_, report, reason) => {
    expect(JSON.parse(stop("reviewer", report)).reason).toContain(reason);
  });

  it.each([
    [
      "a Rerun outside its values",
      REVIEWER.replace("Rerun: none", "Rerun: maybe"),
      "`Rerun:` line",
    ],
    ["no Rerun line", REVIEWER.replace("Rerun: none\n", ""), "`Rerun:` line"],
    [
      "a lens count in another shape",
      REVIEWER.replace("1 findings (0 blocking)", "1 note"),
      "`Spec review:`",
    ],
    ["a missing lens", REVIEWER.replace("  Claims review: skipped", ""), "`Claims review:`"],
    [
      "a findings file not on disk",
      REVIEWER.replace("findings.json", "gone.json"),
      "`Findings file:`",
    ],
  ])("blocks a reviewer report with %s", (_, report, reason) => {
    expect(JSON.parse(stop("reviewer", report)).reason).toContain(reason);
  });
});
