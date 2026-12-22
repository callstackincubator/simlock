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
writeFileSync(join(CWD, "the findings.json"), '{"findings": []}');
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

describe("report-guard.mjs", () => {
  it("lets each stage agent stop once its last message holds its report block", () => {
    expect(
      stop("implementer", "```\nissue: 438  branch: task/438  pr: 456  mode: green\n```"),
    ).toBe("");
    expect(stop("reviewer", REVIEWER)).toBe("");
    expect(stop("hardware-verifier", "PR: #456  Hardware: pass\nRan: e2e/x.test.ts")).toBe("");
  });

  it("accepts selective audit probes but still requires the audit and outstanding proof", () => {
    const report = "issue: 7  branch: task/7  pr: 9  mode: audit\nAssessment: complete";
    const audit = report + "\naudit: stale 0  replaced 0  donewhen 2/2  covered 0/0";
    expect(stop("implementer", audit)).toBe("");
    expect(stop("implementer", audit + "  probed 23/28")).toBe("");
    expect(stop("implementer", report)).toContain("audit:");
    expect(stop("implementer", audit.replace("2/2", "1/2"))).toContain("Done when");
  });

  it("blocks a stage agent that stops with an interim message instead of its report", () => {
    const output = stop(
      "implementer",
      "Four agents are killing the mutants. I'm waiting for them.",
    );

    expect(JSON.parse(output)).toMatchObject({ decision: "block" });
    expect(JSON.parse(output).reason).toContain("report block");
  });

  it("requires a distinct completed assignment for each reported review when no transcript is available", () => {
    const review = (ids: string) =>
      stop("reviewer", `${REVIEWER}\nWorkers: ${ids}`, { assignment: { role: "reviewer" } });
    expect(review("spec=a code=b")).toBe("");
    expect(review("spec=a")).toContain("Missing Code worker ID");
    expect(review("spec=a code=a")).toContain("own completed worker ID");
  });
});
