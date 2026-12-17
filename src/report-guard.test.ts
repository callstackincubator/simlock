import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    {
      type: "user",
      message: {
        content: `${tag("reviewer")}\npr: 90\nround: ${round}${extra}`,
      },
    },
    use("Bash", { command: ".agents/scripts/review-inputs.sh 90" }),
    ...spawns.map((s) =>
      use("Agent", {
        ...(s.type !== undefined && { subagent_type: s.type }),
        prompt: `${tag(s.role)}\ninputs: /tmp/review-90`,
      }),
    ),
    ...sentBack.map((reason) => ({
      type: "user",
      message: {
        content: [{ type: "text", text: `Stop hook feedback:\n${reason}` }],
      },
    })),
  ];
  const file = join(mkdtempSync(join(tmpdir(), "report-guard-run-")), "agent-a1.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return { agent_id: "a1", agent_transcript_path: file };
}

// why: a reviewer run as Codex records it: the prompt is encrypted, an agent is started by a
// `spawn_agent` call that names its type, and a refused stop comes back as a user message.
function rolloutRun(agentTypes: readonly string[], sentBack: readonly string[] = []) {
  const item = (payload: object) => ({ type: "response_item", payload });
  const lines = [
    { type: "session_meta", payload: { id: "c1", thread_source: "subagent" } },
    ...agentTypes.map((type) =>
      item({
        type: "function_call",
        name: "spawn_agent",
        arguments: JSON.stringify({ agent_type: type, fork_turns: "none", message: "gAAAA" }),
      }),
    ),
    ...sentBack.map((reason) =>
      item({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `<hook_prompt>${reason}</hook_prompt>` }],
      }),
    ),
  ];
  const file = join(mkdtempSync(join(tmpdir(), "report-guard-rollout-")), "rollout-c1.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return { agent_id: "c1", agent_transcript_path: file };
}

interface Fix {
  readonly original?: Record<string, string>;
  readonly merged?: Record<string, string>;
  readonly resolved?: Record<string, string>;
  readonly removed?: string;
}

// why: one fix commit on a branch off main, which starts from `original`. `merged` is what main gained and the branch merged
// since the previous check, `resolved` how it resolved the conflict, `removed` a file the fix deletes.
function fixBranch(before: Record<string, string>, after: Record<string, string>, given: Fix) {
  const dir = mkdtempSync(join(tmpdir(), "report-guard-fix-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "merge.conflictStyle", "zdiff3");
  const root = commit({ "README.md": "# Base\n", ...given.original });
  git("switch", "-q", "-c", "task");
  const previous = commit(before);
  git("switch", "-q", "main");
  const base = commit(given.merged ?? {});
  git("update-ref", "refs/remotes/origin/main", base);
  git("switch", "-q", "task");
  if (given.resolved === undefined) git("merge", "-q", "--no-edit", "main");
  else {
    expect(() => git("merge", "-q", "main")).toThrow();
    commit(given.resolved);
  }
  if (given.removed !== undefined) rmSync(join(dir, given.removed));
  return { dir, root, base, previous, head: commit(after) };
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

  it("blocks a build that lists remaining lines and counts no cycles, and only then", () => {
    const head = (mode: string) =>
      `issue: 966  branch: task/966  pr: 975  mode: ${mode}  head: 9d78eb95\ntests: 4/9\n`;
    const remaining = "cycles: 4 so far\nremaining:\n  a\n";

    expect(JSON.parse(stop("implementer", head("build") + remaining)).reason).toContain(
      "no `cycles: <built>/<Tests lines>`",
    );
    expect(stop("implementer", `${head("build")}cycles: n/a\nremaining:\n  none\n`)).toBe("");
    expect(stop("implementer", head("refactor") + remaining)).toBe("");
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

  it("requires a distinct completed assignment for each reported review when no transcript is available", () => {
    const review = (ids: string) =>
      stop("reviewer", `${REVIEWER}\nWorkers: ${ids}`, { assignment: { role: "reviewer" } });
    expect(review("spec=a code=b")).toBe("");
    expect(review("spec=a")).toContain("Missing Code worker ID");
    expect(review("spec=a code=a")).toContain("own completed worker ID");
  });

  it("lets a round 1 or 2 stop once its run started a lens, by agent type or by the tag's role", () => {
    const [round, report] = NO_LENS["PR #1862, round 1, complete"];
    const [round2Number, round2] = NO_LENS["after-1 #103, round 2, incomplete"];

    expect(
      stop("reviewer", report, reviewerRun(round, [{ type: "claims-reviewer", role: "claims" }])),
    ).toBe("");
    expect(stop("reviewer", report, reviewerRun(round, [{ role: "code" }]))).toBe("");
    expect(stop("reviewer", round2, reviewerRun(round2Number, [{ role: "code" }]))).toBe("");
    expect(
      JSON.parse(stop("reviewer", report, reviewerRun(round, [{ type: "Explore", role: "-" }])))
        .reason,
    ).toContain("ran no lens");
  });

  it("lets a round 1 or 2 stop once its run started a lens agent whose tag names no lens role", () => {
    const [round, report] = NO_LENS["PR #1862, round 1, complete"];
    const [round2Number, round2] = NO_LENS["after-1 #103, round 2, incomplete"];

    expect(
      stop("reviewer", report, reviewerRun(round, [{ type: "code-reviewer", role: "-" }])),
    ).toBe("");
    expect(
      stop("reviewer", round2, reviewerRun(round2Number, [{ type: "code-reviewer", role: "-" }])),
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

  // why: the fix-check's report and run over `fixBranch`. `inputs: false` is a run that never built
  // the inputs directory, so only its prompt and report name the range; `unmoved` a check with
  // nothing new since an earlier check's head. Two other checks' directories are named as well.
  function fixCheck(
    before: Record<string, string>,
    after: Record<string, string>,
    given: Fix & { inputs?: boolean; unmoved?: boolean; prompt?: string } = {},
  ) {
    const { dir, root, base, previous, head } = fixBranch(before, after, given);
    const pinned = (name: string, from: string, to: string) => {
      const at = join(dir, name);
      mkdirSync(at);
      writeFileSync(join(at, "base"), `${base}\n`);
      writeFileSync(join(at, "previous"), `${from}\n`);
      writeFileSync(join(at, "commit"), `${to}\n`);
      return at;
    };
    const built = () =>
      given.unmoved === true
        ? [pinned("review-65.old000", root, head), pinned("review-65.abc123", head, head)]
        : [pinned("review-65.old000", base, previous), pinned("review-65.abc123", previous, head)];
    const prompt =
      given.inputs === false
        ? `previous: ${previous}`
        : [...built(), pinned("review-65.other0", root, base)].join("\ninputs: ");
    const report = (assessment: string) =>
      `PR: #65  Round: fix-check  Kind: full  Commit: ${head}\nAssessment: ${assessment}\nRisk: routine. No lens ran; verified by: coordinator.\n${SKIPPED}\nFix: none\nRerun: none\nFindings file: ${join(CWD, "findings.json")}`;
    return (spawns: readonly Spawn[], assessment = "complete", sentBack: string[] = []) =>
      stop("reviewer", report(assessment), {
        ...reviewerRun("fix-check", spawns, sentBack, `\n${prompt}${given.prompt ?? ""}`),
        cwd: dir,
      });
  }
  const CODE = { "src/a.ts": "export const a = 1;\n" };
  const CHANGED = { "src/a.ts": "export const a = 2;\n" };

  it("sends back a fix-check whose fix changed a code or test line and whose run started no code lens, once when it says incomplete", () => {
    const check = fixCheck(
      { ...CODE, "src/a.test.ts": "expect(a).toBe(1);\n" },
      { ...CHANGED, "src/a.test.ts": "expect(a).toBe(2);\n" },
    );

    const { decision, reason } = JSON.parse(check([]));
    expect(decision).toBe("block");
    expect(reason).toContain(
      "src/a.test.ts (2 lines), src/a.ts (2 lines), and this fix-check ran no code lens: spawn the lenses this round owes",
    );
    expect(JSON.parse(check([{ type: "claims-reviewer", role: "claims" }])).decision).toBe("block");
    expect(check([{ type: "code-reviewer", role: "-" }])).toBe("");
    expect(check([{ role: "code" }])).toBe("");
    expect(check([], "incomplete — no lens could start", [reason])).toBe("");
    expect(JSON.parse(check([], "complete", [reason])).decision).toBe("block");
  });

  it("lets the close-out stop with no lens, though its fix changed a code line", () => {
    const closeOut = fixCheck(CODE, CHANGED, { prompt: "\nclose-out: true" });

    expect(closeOut([])).toBe("");
    expect(JSON.parse(fixCheck(CODE, CHANGED)([])).decision).toBe("block");
  });

  it.each([
    ["a comment", { "src/a.ts": "// b\nexport const a = 1;\n" }],
    ["a comment block", { "src/a.ts": "/**\n * b\n */\nexport const a = 1;\n" }],
    ["a Markdown file", { "docs/a.md": "const a = 2;\n" }],
    ["a comment that names a glob", { "src/a.ts": "// src/*.ts\nexport const a = 1;\n" }],
    ["a comment that names a folder glob", { "src/a.ts": "// src/*/a\nexport const a = 1;\n" }],
    ["a one-line block comment", { "src/a.ts": "/* b */\nexport const a = 1;\n" }],
    ["a timeout option's number", { "src/o.ts": "  timeoutMs: 20,\n" }],
    ["a shell comment that names a glob", { "a.sh": "# reads src/*.ts\nrun 1\n" }],
    ["a comment in a shell script", { "a.sh": "# two\nrun 1\n" }],
    ["the lockfile", { "pnpm-lock.yaml": "lockfileVersion: 10\n" }],
    ["a delay's number", { "src/d.ts": "  WAIT_MS: 20,\n" }],
    ["a timeout's number", { "src/t.ts": "const WAIT_TIMEOUT = 2_000;\n" }],
    [
      "the protocol's number",
      {
        "src/p.ts": "export const PROTOCOL_VERSION_RANGE = { min: 8, max: 8 };\n",
      },
    ],
    ["a blank line", { "src/a.ts": "\nexport const a = 1;\n" }],
    ["a retry count in YAML", { "ci.yml": "a:\n  retries: 3\n" }],
    ["nothing", {}],
  ])("lets a fix-check whose fix changed only %s stop with no lens", (_, after) => {
    const before = {
      ...CODE,
      "a.sh": "# one\nrun 1\n",
      "src/t.ts": "const WAIT_TIMEOUT = 1_000;\n",
      "src/d.ts": "  WAIT_MS: 10,\n",
      "src/o.ts": "  timeoutMs: 10,\n",
      "src/p.ts": "export const PROTOCOL_VERSION_RANGE = { min: 7, max: 7 };\n",
      "ci.yml": "a:\n  retries: 2\n",
    };

    expect(fixCheck(before, after as Record<string, string>)([])).toBe("");
  });

  it.each([
    ["a number elsewhere", CHANGED],
    ["more than a timeout's number", { "src/t.ts": "const WAIT_TIMEOUT = 2_000 * n;\n" }],
    ["a timeout's number and the line under it", { "src/t.ts": "const TIMEOUT = 2;\nb();\n" }],
    ["a removed line that starts with --", { "src/s.ts": "let n = 2;\n" }],
    ["a generator method", { "src/g.ts": "*next() {}\n" }],
    ["a number beside a timeout's", { "src/u.ts": "const TIMEOUT = 1, n = 3;\nb(1).retry = 2;\n" }],
    ["a number before a retry's", { "src/u.ts": "const TIMEOUT = 1, n = 2;\nb(2).retry = 2;\n" }],
    ["a number whose name ends in ms", { "src/i.ts": "maxItems: 20,\n" }],
    ["a limit that is no timeout", { "src/c.ts": "const CAP_CLAIMS = 5;\n" }],
    ["a time in an expected value", { "src/m.ts": "startMs: 2,\n" }],
    ["an assertion on a timeout's number", { "src/t.ts": "expect(timeoutMs).toBe(1);\n" }],
    ["code after a comment", { "src/a.ts": "/* c */ f();\nexport const a = 1;\n" }],
    ["code after a comment's end", { "src/a.ts": "/*\n */ f();\nexport const a = 1;\n" }],
    ["code into a comment", { "src/a.ts": "/*\nexport const a = 1;\n*/\n" }],
    ["a style", { "src/a.css": "* { margin: 0 }\n" }],
    ["a retry count's place in YAML", { "ci.yml": "a:\n    retries: 5\n" }],
    ["a command in a shell script", { "a.sh": "#!/bin/sh\nrun 2\n" }],
    ["a shebang", { "a.sh": "#!/bin/bash\nrun 1\n" }],
    ["a private field", { "src/f.ts": "#count = 2;\n" }],
  ])("sends back a lens-less fix-check whose fix changed %s", (_, after) => {
    const before = {
      ...CODE,
      "a.sh": "#!/bin/sh\nrun 1\n",
      "src/i.ts": "maxItems: 10,\n",
      "src/c.ts": "const CAP_CLAIMS = 2;\n",
      "src/m.ts": "startMs: 1,\n",
      "src/u.ts": "const TIMEOUT = 1, n = 2;\nb(1).retry = 2;\n",
      "ci.yml": "a:\n  retries: 5\n",
      "src/t.ts": "const WAIT_TIMEOUT = 1_000;\n",
      "src/s.ts": "let n = 2;\n-- n;\n",
    };

    expect(JSON.parse(fixCheck(before, after as Record<string, string>)([])).reason).toContain(
      "ran no code lens",
    );
  });

  it("asks for no lens over what a merge brought in, and still for one over the fix beside it", () => {
    const merged = { "src/main.ts": "export const m = 1;\n" };

    expect(fixCheck(CODE, { "docs/a.md": "b\n" }, { merged })([])).toBe("");
    const { reason } = JSON.parse(fixCheck(CODE, CHANGED, { merged })([]));
    expect(reason).toContain("in src/a.ts (2 lines), and");
  });

  it("asks for a lens over a conflict the merge resolved by hand, and for none when it kept both sides", () => {
    const original = { "src/a.ts": "export const z = 1;\n" };
    const ours = { "src/a.ts": "export const a = 1;\n" };
    const merged = { "src/a.ts": "export const b = 1;\n" };
    const merge = (text: string) =>
      fixCheck(ours, {}, { original, merged, resolved: { "src/a.ts": text } })([]);

    expect(merge("export const a = 1;\nexport const b = 1;\n")).toBe("");
    expect(JSON.parse(merge("export const a = 1;\nexport const b = 2;\n")).reason).toContain(
      "ran no code lens",
    );
  });

  it("asks for no lens over a file the fix only moved", () => {
    const body = { "src/a.ts": "export const a = 1;\nexport const b = 2;\n" };

    expect(fixCheck(body, { "src/z.ts": body["src/a.ts"] }, { removed: "src/a.ts" })([])).toBe("");
  });

  it("reads an inputs directory written with backslashes, as Windows writes it", () => {
    const { dir, base, previous, head } = fixBranch(CODE, { "docs/a.md": "b\n" }, {});
    const inputs = join(dir, "review-65.win000");
    mkdirSync(inputs);
    for (const [name, text] of Object.entries({
      base,
      previous,
      commit: head,
    })) {
      writeFileSync(join(inputs, name), text);
    }
    const report = `PR: #65  Round: fix-check  Kind: full  Commit: ${head}\nAssessment: complete\nRisk: routine\n${SKIPPED}\nFix: none\nRerun: none\nFindings file: findings.json`;
    const backslashed = `\ninputs: ${inputs.replaceAll("/", "\\")}`;
    writeFileSync(join(dir, "findings.json"), "{}");

    expect(
      stop("reviewer", report, {
        ...reviewerRun("fix-check", [], [], backslashed),
        cwd: dir,
      }),
    ).toBe("");
  });

  it("judges a check at an unmoved head by its own range, not by an earlier check's that ended there", () => {
    expect(fixCheck(CODE, CHANGED, { unmoved: true })([])).toBe("");
  });

  it("judges a fix-check that built no inputs by the commits its prompt and report name", () => {
    expect(JSON.parse(fixCheck(CODE, CHANGED, { inputs: false })([])).decision).toBe("block");
    const merged = { "src/main.ts": "export const m = 1;\n" };
    expect(fixCheck(CODE, { "docs/a.md": "b\n" }, { inputs: false, merged })([])).toBe("");
  });

  it("asks for the code lens on a rerun for a missing scope too", () => {
    const rerun = fixCheck(CODE, CHANGED, {
      prompt: "\nmissing: incomplete — no claims lens",
    });

    expect(JSON.parse(rerun([])).decision).toBe("block");
  });

  it("sends back a lens-less fix-check whose range git cannot read, or nothing names", () => {
    const report = `PR: #65  Round: fix-check  Kind: full  Commit: 79cb205\nAssessment: complete\nRisk: routine\n${SKIPPED}\nFix: none\nRerun: none\nFindings file: findings.json`;

    for (const prompt of ["\nprevious: 1234567", ""]) {
      const { reason } = JSON.parse(
        stop("reviewer", report, reviewerRun("fix-check", [], [], prompt)),
      );
      expect(reason).toContain("nothing shows the fix it checked is mechanical");
      const lens = [{ type: "code-reviewer", role: "code" }];
      expect(stop("reviewer", report, reviewerRun("fix-check", lens, [], prompt))).toBe("");
    }
  });

  it("sends a no-lens round back once when it says incomplete, and every time it says complete", () => {
    const [round, incomplete] = NO_LENS["before-2 #77, round 1, incomplete"];
    const [, complete] = NO_LENS["PR #1862, round 1, complete"];
    const first = JSON.parse(stop("reviewer", incomplete, reviewerRun(round, []))).reason as string;
    const again = reviewerRun(round, [], [first]);

    expect(stop("reviewer", incomplete, again)).toBe("");
    expect(JSON.parse(stop("reviewer", complete, again)).reason).toContain("ran no lens");
  });

  it("reads a Codex rollout: a round stops once its run started a lens agent, and is sent back when it started none, once when it says incomplete", () => {
    const [, incomplete] = NO_LENS["before-2 #77, round 1, incomplete"];
    const [, complete] = NO_LENS["PR #1862, round 1, complete"];

    expect(stop("reviewer", complete, rolloutRun(["explorer", "code-reviewer"]))).toBe("");
    expect(JSON.parse(stop("reviewer", complete, rolloutRun(["explorer"]))).reason).toContain(
      "Round 1 ran no lens",
    );
    const first = JSON.parse(stop("reviewer", incomplete, rolloutRun([]))).reason as string;
    expect(first).toContain("Round 1 ran no lens");
    expect(stop("reviewer", incomplete, rolloutRun([], [first]))).toBe("");
  });

  it("judges no lenses when the run's transcript cannot be read", () => {
    const [, report] = NO_LENS["PR #1862, round 1, complete"];

    expect(
      stop("reviewer", report, {
        agent_id: "a1",
        agent_transcript_path: "/no/such.jsonl",
      }),
    ).toBe("");
    expect(
      stop("reviewer", report, {
        agent_id: "a1",
        transcript_path: "/no/session.jsonl",
      }),
    ).toBe("");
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
      "a findings file with a space, in backticks",
      REVIEWER.replace("findings.json", "`the findings.json`."),
    ],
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
