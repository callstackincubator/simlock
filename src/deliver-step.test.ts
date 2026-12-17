import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { answerTo, readState } from "../.agents/scripts/deliver-step.mjs";
import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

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

// why: a clone of the case's own with a second worktree, so no result rests on where this checkout
// lies. Its root is the folder's one real name, as git prints it: on Windows the temporary folder
// also has a short form.
function clone() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "deliver-step-clone-")));
  const main = join(root, "main");
  const other = join(root, "other");
  mkdirSync(main);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", ...args], { cwd: main });
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  git("commit", "-q", "--allow-empty", "-m", "one");
  git("worktree", "add", "-q", "--detach", other);
  return { root, main, other };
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

  it("prints, for every stage it starts, a prompt the tool guard accepts", () => {
    const guard = (stdout: string) => {
      const lines = stdout.split("\n");
      const at = lines.indexOf("prompt:");
      const input = {
        subagent_type: lines[0]?.replace("spawn: ", ""),
        description: lines[1]?.replace("description: ", ""),
        model: lines.find((l) => l.startsWith("model: "))?.slice(7),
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
        d.answer({
          report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }),
        }),
        d.answer({ report: FIX, head: sha(2) }),
        d.answer({ report: review("2", sha(2)), head: sha(2) }),
        d.answer({
          report: hardware("fail", "Lines: 3 fail\nEvidence: boots: expected 1"),
        }),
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

    expect(
      d.answer({
        report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }),
      }),
    ).toContain(
      [
        "issue: 7",
        "branch: task/7",
        "pr: 9",
        "mode: fix",
        `base-sha: ${BASE}`,
        `merge-base: ${BASE}`,
        `head: ${sha(1)}`,
        `previous: ${sha(1)}`,
        `findings: ${KEPT}`,
        "fixes:",
        `  ${R1_FIX}`,
        "resolution-ledger:",
        "  R1 code, probe fails, open",
      ].join("\n"),
    );
    expect(d.answer({ report: FIX, head: sha(2) })).toContain(
      [
        "issue: 7",
        "branch: task/7",
        "pr: 9",
        "round: 2",
        `base-sha: ${BASE}`,
        `merge-base: ${BASE}`,
        `head: ${sha(2)}`,
        `previous: ${sha(1)}`,
        `findings: ${KEPT}`,
        "resolution-ledger:",
        "  R1 code, probe fails, open",
      ].join("\n"),
    );
  });

  it("builds again while a report lists remaining lines and built a cycle, asks for a decision on a run that built none, and parks a second such run in a row", () => {
    const d = delivery();
    const short = implementer("build", "remaining:\n  B2: a second lease is refused\n");

    expect(d.answer({ report: short.replace("cycles: 2/2", "cycles: 1/2") })).toContain(
      "mode: build\nremaining:\n  B2: a second lease is refused",
    );
    const stuck = short.replace("cycles: 2/2", "cycles: 1/2");
    expect(d.answer({ report: stuck, source: "/out/stuck.output" })).toBe(
      "decide: the build built no cycle since its last run: complete. Its remaining lines: " +
        "B2: a second lease is refused. Choose how each is proven with --decision, or park",
    );
    expect(
      d.answer({
        report: stuck,
        source: "/out/stuck.output",
        decisions: ["B2 is proven through the harness"],
      }),
    ).toContain("mode: build\ndecision: B2 is proven through the harness\nremaining:\n  B2");
    expect(d.next({ report: stuck })).toBe(
      "park: the build built no cycle since its last run: complete",
    );
    expect(d.next({ restart: true })).toBe("spawn: implementer build -");
    const need = `${stuck}open:\n  spec needs: which seam proves B2\n`;
    expect(d.next({ report: need })).toBe("decide: spec needs: which seam proves B2");
    expect(d.next({ report: need })).toBe(
      "park: the build built no cycle since its last run: complete",
    );
    expect(d.next({ restart: true })).toBe("decide: spec needs: which seam proves B2");
    expect(d.next({ report: stuck })).toMatch(/^decide: the build built no cycle/);
    expect(delivery().next({ report: BUILD })).toBe("spawn: implementer audit -");
  });

  it("takes a build that counts no cycles as one that built none, unless it lists fewer remaining lines than its last run", () => {
    const d = delivery();
    const uncounted = (...lines: string[]) =>
      implementer("build", `remaining:\n${lines.map((l) => `  ${l}\n`).join("")}`).replace(
        "cycles: 2/2",
        "cycles: all built",
      );

    expect(d.next({ report: uncounted("B2: a", "B3: b") })).toBe("spawn: implementer build -");
    expect(d.next({ report: uncounted("B3: b") })).toBe("spawn: implementer build -");
    expect(d.next({ report: uncounted("B3: the rest of b") })).toMatch(
      /^decide: the build built no cycle/,
    );
    expect(d.next({ report: uncounted("B3: b") })).toMatch(/^park: the build built no cycle/);
  });

  it("asks about a spec need of a second build with no cycle that has no Tests line left", () => {
    const d = delivery();
    d.answer({
      report: implementer("build", "remaining:\n  B2: a second lease is refused\n"),
    });
    const done = implementer("build", "open:\n  spec needs: which code a refusal has\n");
    d.answer({
      report: done.replace("open:", "remaining:\n  B2: a second lease\nopen:"),
    });

    expect(d.next({ report: done })).toBe("decide: spec needs: which code a refusal has");
  });

  it.each([
    [
      "build",
      implementer("build").replace(
        "Assessment: complete",
        "Assessment: incomplete — no Windows host",
      ),
    ],
    [
      "audit",
      implementer("audit", "open:\n  the lint run was not run\n").replace(
        "Assessment: complete",
        "Assessment: incomplete — no Windows host",
      ),
    ],
  ])(
    "asks for a decision when a %s says it is incomplete, and goes on only on one",
    (mode, report) => {
      const d = delivery();
      if (mode === "audit") d.answer({ report: BUILD });

      expect(d.answer({ report, source: "/out/same.output" })).toMatch(
        new RegExp(`^decide: the ${mode} reports incomplete — no Windows host\\.`),
      );
      expect(
        d.next({
          report,
          source: "/out/same.output",
          decisions: ["go on: CI runs Windows"],
        }),
      ).toBe(mode === "build" ? "spawn: implementer audit -" : "spawn: reviewer review 1");
    },
  );

  it("takes an implementer report with no Assessment line as complete", () => {
    const d = delivery();
    d.answer({ report: BUILD });

    expect(d.next({ report: AUDIT.replace("Assessment: complete\n", "") })).toBe(
      "spawn: reviewer review 1",
    );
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

  it("refuses to answer when pr-shas.sh could not read the PR's commits", () => {
    const d = delivery();

    expect(() =>
      d.answer({
        report: BUILD,
        shas: "base unknown\nmerge-base unknown\nhead unknown\n",
      }),
    ).toThrow("pr-shas.sh could not read #9's commits: run this again");
  });

  it("starts an ADR PR at review round 1 and finishes it with code and claims skipped, in its stack", () => {
    const d = delivery("feature/5-adr", { n: "8", pr: 8 });

    expect(d.answer().split("\n")).toEqual(
      expect.arrayContaining([
        "ledger: pr=8 issue=5 stage=review round=1 role=reviewer lens=-",
        "assignment: reviewer",
        "issue: 5",
        "branch: feature/5-adr",
      ]),
    );
    expect(
      d
        .answer({ report: review("1", sha(1)).replace("PR: #9", "PR: #8") })
        .split("\n")
        .slice(2),
    ).toEqual([
      `2. node .agents/scripts/review-ledger.mjs 8 --issue 5 --findings ${cited(KEPT.replace("/9-", "/8-"))} --round 1:${sha(1)} --skipped code,claims`,
      "3. gh pr ready 8",
      "4. the PR waits in its feature's stack: no gate",
    ]);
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
        `findings: ${KEPT}\nfixes:\n  ci: src/a.test.ts > frees (CI run 5)`,
    );
  });

  const finding = (id: string, role = "code") => R1_FIX.replace("R1 code", `${id} ${role}`);
  // why: a delivery whose round 1 and round 2 each found something, and then one fix-check per list
  // of finding lines: the answers to the fix-checks, and the reviewer prompt each one ran on.
  function checksAfter(first: Review, ...checks: readonly (readonly string[])[]) {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({
      report: review("1", sha(1), { fix: finding("R1"), rerun: "round 2", ...first }),
    });
    const second = d.answer({ report: FIX });
    d.answer({
      report: review("2", sha(1), { fix: finding("R2"), rerun: "fix-check" }),
    });
    const prompts = [second];
    const answers = checks.map((lines) => {
      prompts.push(d.answer({ report: FIX }));
      const fix = lines.length === 0 ? "none" : `\n- ${lines.join("\n- ")}`;
      return d.next({ report: review("fix-check", sha(1), { fix }) });
    });
    return { ...d, answers, prompts };
  }
  const fixChecks = (...checks: readonly (readonly string[])[]) => checksAfter({}, ...checks);
  const GOES_ON = "spawn: implementer fix fix-check";
  const LEFT_OPEN = "park: 1 blocking findings open after the last check, the close-out";
  const marks = (prompt: string | undefined) =>
    /^(?:last|close-out|external): true$/m.exec(prompt ?? "")?.[0] ?? "none";

  it("gives a new finding at the cap one fix run and a close-out, and parks on what that leaves open", () => {
    const { answers, prompts } = fixChecks([finding("R3")], [finding("R4")]);

    expect(answers).toEqual([GOES_ON, LEFT_OPEN]);
    expect(prompts.map(marks)).toEqual(["none", "last: true", "close-out: true"]);
  });

  it("goes to the gate when the close-out finds nothing open", () => {
    const { answers } = fixChecks([finding("R3")], []);

    expect(answers).toEqual([GOES_ON, reviewed().passed]);
  });

  it.each([
    ["one line each", [finding("R5"), finding("R2")]],
    ["several on one line", [`${finding("R5")}. ${finding("R2")}`]],
    ["its role in parentheses", [finding("R5"), finding("R2").replace("R2 code:", "R2 (code):")]],
    ["its role after a colon", [finding("R5"), finding("R2").replace("R2 code:", "R2: code")]],
    ["beside a claims one", [`${finding("R8", "claims")}. ${finding("R2")}`]],
  ])(
    "parks at the cap on a finding two checks in a row found open, its lines written as %s",
    (_name, again) => {
      expect(fixChecks(again).answers).toEqual(["park: R2 still open after its fix, past the cap"]);
    },
  );

  it("closes out a claims finding two checks in a row found open, where a code one parks", () => {
    expect(fixChecks([finding("R2", "claims")]).answers).toEqual([GOES_ON]);
  });

  it("allows two more checks before the close-out once a review's Risk line says high", () => {
    const fresh = ["R3", "R4", "R5", "R6"].map((id) => [finding(id)]);
    const { answers, prompts } = checksAfter({ risk: "high — the change moves a lock" }, ...fresh);

    expect(answers).toEqual([GOES_ON, GOES_ON, GOES_ON, LEFT_OPEN]);
    expect(prompts.map(marks)).toEqual(["none", "none", "none", "last: true", "close-out: true"]);
  });

  it("gives a restart that lifted a park one more check and a close-out, not a new cap", () => {
    const d = fixChecks([finding("R3")], [finding("R4")]);
    d.answer({ restart: true, fixes: [finding("R4")] });
    const check = d.answer({ report: FIX });
    const open = d.next({ report: review("fix-check", sha(1), { fix: finding("R8") }) });
    const closeOut = d.answer({ report: FIX });

    expect([marks(check), open, marks(closeOut)]).toEqual([
      "last: true",
      GOES_ON,
      "close-out: true",
    ]);
    expect(d.next({ report: review("fix-check", sha(1), { fix: finding("R9") }) })).toBe(LEFT_OPEN);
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

  it("answers CodeRabbit findings nobody answered at the gate with one check, a fix run and a close-out", () => {
    const d = reviewed();
    const refusal = "not merged: PR #9 has 2 CodeRabbit finding(s) nobody answered: reply to each";

    const check = d.answer({ report: refusal });
    const fix = d.next({ report: review("fix-check", sha(1), { fix: finding("R2") }) });
    const closeOut = d.answer({ report: FIX });

    expect([marks(check), fix, marks(closeOut)]).toEqual([
      "external: true",
      GOES_ON,
      "close-out: true",
    ]);
    expect(d.next({ report: review("fix-check", sha(1)) })).toBe(d.passed);
    expect(d.next({ report: refusal })).toBe(`park: ${refusal}`);
  });

  it("takes no extension past the first fix-check while a Spec needs is open", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({
      report: review("1", sha(1), { fix: R1_FIX, rerun: "fix-check" }),
    });
    d.answer({ report: FIX, head: sha(2) });
    const open = { fix: R1_FIX, needs: "whether a freed lease may be renewed" };

    expect(d.answer({ report: review("fix-check", sha(2), open), head: sha(2) })).toBe(
      "decide: whether a freed lease may be renewed",
    );
    expect(
      d.next({
        report: review("fix-check", sha(2), open),
        head: sha(2),
        decisions: ["no"],
      }),
    ).toBe("park: 2 blocking findings open after the last check");
  });

  // why: a delivery whose next report is that round's, and the report lines every check before it
  // left: the last complete check's commit, findings file and ledger.
  function before(round: string) {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    if (round === "1") return { ...d, past: [] };
    d.answer({
      report: review("1", sha(1), {
        fix: R1_FIX,
        rerun: OWED[round] ?? "none",
      }),
    });
    d.answer({ report: FIX, head: sha(2) });
    return { ...d, past: [`previous: ${sha(1)}`] };
  }
  const OWED: Record<string, string> = {
    "2": "round 2",
    "fix-check": "fix-check",
  };
  const short = (round: string) =>
    review(round, sha(2), {
      assessment: "incomplete — the claims lens left src/a.ts unread",
    });
  const PARKED =
    /^park: review .* is incomplete: incomplete — the claims lens left src\/a.ts unread$/;

  it.each([
    ["1", 3],
    ["2", 3],
    ["fix-check", 3],
    ["1", 0],
    ["2", 0],
    ["fix-check", 0],
    ["1", undefined],
  ])(
    "runs an incomplete round %s with %s lens runs once more for what it left out, and parks when that is incomplete too",
    (round, lenses) => {
      const d = before(round);
      const given = {
        head: sha(2),
        ...(lenses === undefined ? {} : { lenses }),
      };
      const again = d.answer({ report: short(round), ...given });

      expect(again).toContain(`round: ${round}\nbase-sha: ${BASE}`);
      for (const line of d.past) expect(again).toContain(line);
      expect(again).not.toContain(`previous: ${sha(2)}`);
      expect(d.next({ report: `${short(round)}\nagain`, ...given })).toMatch(PARKED);
    },
  );

  it.each(["1", "2", "fix-check"])(
    "gives an incomplete round %s's second run what is missing, its findings and its ledger, and nothing missing when no lens ran or the head moved",
    (round) => {
      const carried = [
        `missing: incomplete — the claims lens left src/a.ts unread`,
        `findings: ${KEPT}`,
        "resolution-ledger:",
        "  R1 code, probe fails, open",
      ];
      const d = before(round);

      expect(d.answer({ report: short(round), lenses: 2, head: sha(2) })).toContain(
        carried.join("\n"),
      );
      expect(before(round).answer({ report: short(round), head: sha(2) })).toContain(
        carried.join("\n"),
      );
      expect(before(round).answer({ report: short(round), lenses: 0, head: sha(2) })).not.toContain(
        "missing:",
      );
      expect(before(round).answer({ report: short(round), lenses: 2, head: sha(3) })).not.toContain(
        "missing:",
      );
    },
  );

  it.each([
    ["1", 2],
    ["1", 0],
    ["2", 2],
    ["fix-check", 2],
  ])(
    "owes round %s again after a fix report nobody asked for, when it was incomplete with %s lens runs",
    (round, lenses) => {
      const d = before(round);
      d.answer({ report: short(round), lenses, head: sha(2) });

      expect(d.answer({ report: FIX, head: sha(3) })).toContain(`\nround: ${round}\n`);
    },
  );

  it("keeps the round 2 a round 1 report asks for when --fix comes with that report", () => {
    const d = before("1");
    const report = review("1", sha(1), { fix: R1_FIX, rerun: "round 2" });
    d.answer({ report, fixes: ["ci: src/a.test.ts > frees"] });

    expect(d.next({ report: FIX, head: sha(2) })).toBe("spawn: reviewer review 2");
  });

  it("gives the second run the missing line when the lenses that ran found nothing (Ledger none)", () => {
    const report = short("1").replace("Ledger: R1 code, probe fails, open", "Ledger: none");

    expect(before("1").answer({ report, lenses: 2, head: sha(2) })).toContain("\nmissing: ");
  });

  it("gives the second run every line of what the first says it left out", () => {
    const report = short("1").replace(
      "left src/a.ts unread",
      "left unread:\n- src/a.ts\nnone of docs/",
    );

    expect(before("1").answer({ report, lenses: 2, head: sha(2) })).toContain(
      "missing: incomplete — the claims lens left unread: src/a.ts none of docs/\n",
    );
  });

  it("keeps the ledger an incomplete check was given when its report has none", () => {
    const report = short("2")
      .replace("Ledger: R1 code, probe fails, open", "Ledger: none")
      .replace("Fix: none", `Fix: ${finding("R5")}`);

    expect(before("2").answer({ report, lenses: 2, head: sha(2) })).toContain(
      "resolution-ledger:\n  R1 code, probe fails, open",
    );
  });

  it.each(["audit", "fix", "refactor"])(
    "asks about a spec need of a %s report that follows two builds with no cycle",
    (mode) => {
      const d = delivery();
      const left = "remaining:\n  B2: a second lease is refused\n";
      d.answer({ report: implementer("build", left) });
      d.answer({ report: implementer("build", left) });
      d.answer({
        report: `${implementer("build", left)}again`,
        decisions: ["the harness"],
      });
      const report = implementer(mode, `${left}open:\n  spec needs: which seam proves B2\n`);

      expect(d.next({ report })).toBe("decide: spec needs: which seam proves B2");
    },
  );

  it.each(["2", "fix-check"])(
    "keeps the Fix lines an incomplete round %s had when its second run lists none and no ledger",
    (round) => {
      const d = before(round);
      const first = short(round).replace("Fix: none", `Fix: ${finding("R5")}`);
      const second = short(round).replace("Ledger: R1 code, probe fails, open", "Ledger: none");
      d.answer({ report: first, lenses: 2, head: sha(2) });
      d.answer({ report: second, lenses: 2, head: sha(2) });

      expect(d.status()).toContain(`Fix:\n- ${finding("R5")}\nLedger:\n- R1 code, probe fails`);
    },
  );

  it("owes round 1 after a --fix run that came before it", () => {
    const d = before("1");
    d.answer({ fixes: ["donewhen: the website build was never run"] });

    expect(d.next({ report: FIX })).toBe("spawn: reviewer review 1");
  });

  it("owes round 1 after a --fix run when round 1 was incomplete twice with no lens run", () => {
    const d = before("1");
    d.answer({ report: short("1"), lenses: 0 });
    d.answer({ report: `${short("1")}\nagain`, lenses: 0 });
    d.answer({ restart: true, fixes: [R1_FIX] });

    expect(d.next({ report: FIX })).toBe("spawn: reviewer review 1");
  });

  it.each(["1", "2", "fix-check"])(
    "once the second run of a round %s is complete, its fix run starts from that run's commit",
    (round) => {
      const d = before(round);
      d.answer({ report: short(round), lenses: 2, head: sha(2) });
      const done = review(round, sha(4), {
        fix: finding("R5"),
        rerun: "fix-check",
      });

      expect(d.answer({ report: done, head: sha(4) })).toContain(`previous: ${sha(4)}`);
    },
  );

  it.each(["1", "2", "fix-check"])(
    "after an incomplete round %s parked, a --fix run carries its findings and is checked by that round, from the last complete check",
    (round) => {
      const d = before(round);
      d.answer({ report: short(round), lenses: 2, head: sha(2) });
      d.answer({ report: `${short(round)}\nagain`, lenses: 2, head: sha(2) });
      const fix = d.answer({ restart: true, fixes: [R1_FIX], head: sha(2) });

      expect(fix).toContain(`previous: ${sha(2)}`);
      expect(fix).toContain(`findings: ${KEPT}`);
      expect(fix).toContain("resolution-ledger:\n  R1 code, probe fails, open");
      const check = d.answer({ report: FIX, head: sha(3) });
      expect(check).toContain(`\nround: ${round}\n`);
      for (const line of d.past) expect(check).toContain(line);
      expect(check).not.toContain(`previous: ${sha(2)}`);
      expect(d.answer({ report: `${FIX}again`, head: sha(2) })).not.toContain("missing:");
      expect(check).toContain("resolution-ledger:\n  R1 code, probe fails, open");
    },
  );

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

  it.each<[string, Given, Given]>([
    ["given --stacked on the first call only", { flags: { stacked: true } }, {}],
    ["based on another task's branch", {}, { baseRef: "task/6" }],
  ])("leaves a stacked PR in its stack when it is %s", (_name, first, later) => {
    const d = delivery();
    d.answer(first);
    d.answer({ report: BUILD, ...later });
    d.answer({ report: AUDIT, ...later });

    expect(
      d
        .answer({ report: review("1", sha(1)), ...later })
        .split("\n")
        .at(-1),
    ).toBe("4. the PR waits in its feature's stack: no gate");
  });

  it("sends a stacked PR back from the stack's gate through a sync and the gate of the stack's top", () => {
    const d = delivery();
    const top = { flags: { stacked: true }, stack: "stack #8 -> #9 -> #10\n" };
    const red = "not merged: CI not green on PR #9: fail Unit tests;";
    d.answer({ report: BUILD, ...top });
    d.answer({ report: AUDIT, ...top });
    d.answer({ report: review("1", sha(1)), ...top });

    expect(
      d.answer({
        report: red,
        ...top,
        triage: "unknown src/a.test.ts > x (CI run 5)\nrerun 5\n",
      }),
    ).toBe("gate: .agents/scripts/merge-pr.sh 10");
    expect(d.next({ report: red, ...top })).toBe("spawn: implementer fix 1");
    d.answer({ report: FIX, head: sha(2), ...top });
    expect(
      d
        .answer({ report: review("fix-check", sha(2)), head: sha(2), ...top })
        .split("\n")
        .slice(4),
    ).toEqual(["4. .agents/scripts/stack-sync.sh 10", "5. .agents/scripts/merge-pr.sh 10"]);
  });

  it("finishes a refactor's ledger without a spec review", () => {
    const refactor = delivery("refactor/7");
    refactor.answer({
      report: implementer("refactor").replace("task/7", "refactor/7"),
    });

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
      const out = failing.next({
        report: hardware("fail", `Lines: 3 fail\nEvidence: run ${i}`),
      });
      failing.answer({
        report: implementer("hardware-fix", `fixes:\n  run ${i}\n`),
      });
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
      known.next({
        report: hardware("pass", "Lines: 3 not covered (known)\nEvidence: none"),
      }),
    ).toBe(
      "park: a Done when line is unproven, its test fails without the PR: 3 not covered (known)",
    );
  });

  // why: the verifier starts each Evidence line with its triage class; only a failure that may be the PR's starts a hardware-fix run.
  const laneRun = (lines: string, evidence: string) =>
    hardware("fail", `Lines: ${lines}\nEvidence: ${evidence}`);
  const REACH = "reach e2e/slow-a.test.ts > boots: expected 1 to be 2";
  const BASE_LINE =
    "base e2e/slow-b.test.ts > other: the nightly run on main failed it at 0123456789";
  const FLAKY = "flaky e2e/slow-c.test.ts > fold: #1941 names it";
  const UNSORTED =
    "unsorted e2e/slow-d.test.ts > pan: the PR did not change its file; run it at the merge base";
  function toLane(c: ReturnType<typeof command>) {
    c.run("7", "--report", c.file("build.txt", BUILD));
    c.run("7", "--report", c.file("audit.txt", implementer("audit", "hardware: 3\n")));
    return c.run("7", "--report", c.file("r1.txt", review("1", sha(1)))).stdout;
  }
  const laneOf = (c: ReturnType<typeof command>) => readState(c.status())?.lane;

  it.each([
    [
      "a reach line, with the other classes left out of the fix run",
      `${REACH}\n  ${BASE_LINE}`,
      [REACH],
    ],
    // why: an unsorted line is one the verifier could not rerun at the merge base; nothing showed it is not the PR's, so the fix run sorts it first.
    ["an unsorted line, which the fix run sorts first", `${UNSORTED}\n  ${FLAKY}`, [UNSORTED]],
  ])(
    "as a command, a lane run that failed on %s starts a hardware-fix with only those lines and spends a lane run",
    (_name, evidence, sent) => {
      const c = command();
      expect(toLane(c)).toContain("role: hardware-verifier");

      const out = c.run("7", "--report", c.file("hw.txt", laneRun("3 fail", evidence))).stdout;

      expect(out).toContain("mode: hardware-fix");
      expect(out.split("fixes:\n")[1]?.split("\n")).toEqual([
        ...sent.map((l) => `  ${l}`),
        "  load: e2e/slow-a.test.ts, 4 min, log l.log, load 2.1 on 12 cores before the run",
      ]);
      expect(laneOf(c)).toMatchObject({ runs: 1, fails: 1, ok: false });
    },
  );

  const OTHERS = `${BASE_LINE}\n  ${FLAKY}\n  load e2e/slow-e.test.ts > key frames: load 131.9 on 12 cores, over 2 per core`;

  it("as a command, a lane run that failed only on base, flaky or load tests passes when every line passed, spending no lane run", () => {
    const c = command();
    toLane(c);

    const out = c.run("7", "--report", c.file("hw.txt", laneRun("3 pass", OTHERS))).stdout;

    expect(out.split("\n").at(0)).toBe("finish:");
    expect(out).toContain(".agents/scripts/merge-pr.sh 9");
    expect(laneOf(c)).toMatchObject({ runs: 1, fails: 0, ok: true });
  });

  // why: attempt 1 runs with --bail=1, so a failure that is not the PR's leaves the lines after it unrun, with no `fail` word.
  it("as a command, a first lane run stopped by --bail on tests that are not the PR's runs the lane once more in full, and a line still unproven after it parks naming the classes", () => {
    const c = command();
    toLane(c);

    const again = c.run(
      "7",
      "--report",
      c.file("hw1.txt", laneRun("3 pass, 4 not covered", OTHERS)),
    ).stdout;
    const lane1 = laneOf(c);
    const parked = c.run(
      "7",
      "--report",
      c.file("hw2.txt", laneRun("3 pass, 4 fail", OTHERS)),
    ).stdout;

    expect(again).toContain("role: hardware-verifier");
    expect(again).toContain("lines: 3\nattempt: 2");
    expect(lane1).toMatchObject({ runs: 1, fails: 0, ok: false });
    expect(parked.split("\n").at(-1)).toBe(
      "park: a Done when line is unproven, its failing tests are not the PR's (base, flaky, load): 3 pass, 4 fail",
    );
    expect(laneOf(c)).toMatchObject({ runs: 2, fails: 0, ok: false });
  });

  it("as a command, the full rerun after a --bail stop that passes every line goes on to the gate", () => {
    const c = command();
    toLane(c);
    c.run("7", "--report", c.file("hw1.txt", laneRun("3 fail", OTHERS)));

    const out = c.run(
      "7",
      "--report",
      c.file("hw2.txt", hardware("pass", "Lines: 3 pass\nEvidence: none")),
    ).stdout;

    expect(out.split("\n").at(0)).toBe("finish:");
    expect(laneOf(c)).toMatchObject({ runs: 2, fails: 0, ok: true });
  });

  it("as a command, a failed lane run with no Evidence line to sort parks saying so", () => {
    const c = command();
    toLane(c);

    const out = c.run("7", "--report", c.file("hw.txt", laneRun("3 fail", "none"))).stdout;

    expect(out.split("\n").at(-1)).toBe(
      "park: the lane run failed with no Evidence line to sort: 3 fail",
    );
  });

  it("answers the gate: merged, a rerun and the gate again, one fix run for red CI, then a park", () => {
    const d = reviewed();
    const red = "not merged: CI not green on PR #9: fail Unit tests;";
    const unknown = "unknown src/a.test.ts > frees (CI run 5)\nrerun 5\n";

    expect([
      d.next({ report: red, triage: unknown }),
      d.next({ report: red }),
      d.next({ report: FIX, head: sha(2) }),
      d.next({ report: review("fix-check", sha(2)), head: sha(2) }),
      d.next({ report: red, head: sha(2) }),
    ]).toEqual([
      "gate: .agents/scripts/merge-pr.sh 9",
      "spawn: implementer fix 1",
      "spawn: reviewer review fix-check",
      "finish:",
      `park: ${red}`,
    ]);
    expect(
      reviewed().next({
        report: "merge-pr: #9 pending 1 check(s)\nmerged #9\n",
      }),
    ).toBe("done: merged #9");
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

  it.each([
    ["a line of its own", "ci: src/a.test.ts > frees"],
    ["a stack merge", "stack: merge origin/main"],
  ])("keeps the round 2 that is owed when a --fix run is %s", (_name, line) => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({
      report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }),
    });
    d.answer({ report: FIX, head: sha(2) });
    d.answer({ fixes: [line], head: sha(2) });

    expect(d.next({ report: FIX, head: sha(3) })).toBe("spawn: reviewer review 2");
  });

  it("gives the same answer and counts nothing twice when the same report file is given again", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    const report = review("1", sha(1), { fix: R1_FIX, rerun: "round 2" });
    const first = d.answer({ report, source: "/out/review.output" });
    const status = d.status();

    expect(d.answer({ report, source: "/out/review.output" })).toBe(first);
    expect(d.answer()).toBe(first);
    expect(d.status()).toBe(status);
  });

  it("keeps in Status two lines for a reader, the open Fix and Ledger lines and one State line", () => {
    const d = delivery();
    d.answer({ report: BUILD });
    d.answer({ report: AUDIT });
    d.answer({
      report: review("1", sha(1), { fix: R1_FIX, rerun: "round 2" }),
    });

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
    const c = command();

    expect(c.run("7", "--base", "task/6").stdout.split("\n")).toEqual(
      expect.arrayContaining([
        "ledger: pr=- issue=7 stage=build round=- role=implementer lens=-",
        "assignment: implementer",
        "issue: 7",
        "branch: task/7",
        "mode: build",
        "base: task/6",
      ]),
    );
    expect(c.run("7", "--report", c.file("build.txt", BUILD))).toMatchObject({
      status: 0,
      stdout: expect.stringContaining(`mode: audit\nbase-sha: ${BASE}`),
    });
    expect(c.status()).toContain('"stacked":true');
    expect(c.run("7").stdout).toContain("mode: audit");
    expect(c.run("7", "--report", c.file("none.txt", "All done."))).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "deliver-step: the report holds no report block: ask the agent for it with SendMessage; nothing was written",
    });
    expect(c.run("task-7")).toMatchObject({ status: 2, stdout: "" });
  });

  it("as a command, keeps the state of a delivery with no PR in its pending file, and hands it to the PR's Status", () => {
    const c = command();

    c.run("7", "--stacked");
    expect(c.pending(7)).toContain('"stacked":true');
    expect(c.status()).toBe("");
    c.run("7", "--report", c.file("build.txt", BUILD));

    expect(c.pending(7)).toBeNull();
    expect(c.status()).toContain('"stacked":true');
  });

  it("as a command, writes no local path into the Status: one inside the checkout is relative to it, any other is cut to its file name", () => {
    const { main: checkout } = clone();
    const c = command("task/7", "9", false, checkout);
    const log = "/home/jane/logs/lane.log";
    const fix = `R1 code: ${join(checkout, "src", "x.ts")}:12 leaks, see ${log}`;
    c.run("7", "--report", c.file("build.txt", BUILD));
    c.run("7", "--report", c.file("audit.txt", implementer("audit", "hardware: 3\n")));
    c.run("7", "--report", c.file("r1.txt", review("1", sha(1), { fix, rerun: "fix-check" })));

    const status = c.status().split("\n");
    expect(status.slice(0, 4)).toEqual([
      "Implement: audit done  Review: round 1 at 1111111, 1 fixes open  Hardware: lines 3 not run  Gate: not run",
      "Next: implement fix, then fix-check",
      "Fix:",
      `- R1 code: ${join("src", "x.ts")}:12 leaks, see lane.log`,
    ]);
    expect(c.status()).toContain('"findings":"deliver-step/9-findings.json"');

    c.run("7", "--report", c.file("fix.txt", FIX));
    c.run("7", "--report", c.file("fc.txt", review("fix-check", sha(1))));
    const lane = hardware(
      "fail",
      `Lines: 3 fail\nEvidence: unsorted boots: no C:\\Users\\jane\\AppData\\out.png`,
    ).replace("/tmp/l.log", log);
    c.run("7", "--report", c.file("hw.txt", lane));
    expect(readState(c.status()).hw).toMatchObject({
      ran: "e2e/slow-a.test.ts, 4 min, log lane.log, load 2.1 on 12 cores before the run",
      evidence: ["unsorted boots: no out.png"],
    });

    const refused = `not merged: CI not green, log ${log}`;
    c.run("7", "--decision", `keep ${log}`, "--report", c.file("gate.txt", refused));
    c.run("7", "--report", c.file("gate2.txt", refused.replace("CI not green", "held")));
    expect(c.status()).toContain("\nNext: parked: not merged: held, log lane.log\n");
    const red = c.file("red.txt", `unknown ${log} > boots (CI run 5)\n`);
    c.run("7", "--report", c.file("gate3.txt", refused), "--triage-file", red);
    expect(readState(c.status()).unknown).toEqual(["lane.log > boots (CI run 5)"]);
    c.run("7", "--decision", `keep ${log}`);
    expect(readState(c.status()).decisions).toEqual(["keep lane.log"]);
    expect(c.status()).not.toContain("jane");
  });

  it("as a command, names the same kept findings file in another worktree of the clone", () => {
    const { root, main, other } = clone();
    const file = (name: string, text: string) => {
      writeFileSync(join(root, name), text);
      return join(root, name);
    };
    const given = ["--status-file", join(root, "status.md"), "--branch", "task/7", "--pr", "9"];
    given.push("--shas-file", file("shas.txt", SHAS(sha(1))));
    given.push("--triage-file", file("none.txt", "none\n"));
    const run = (cwd: string, ...args: string[]) =>
      spawnSync(process.execPath, [join(SCRIPTS, "deliver-step.mjs"), "7", ...args, ...given], {
        cwd,
        encoding: "utf8",
      }).stdout;
    const named = (out: string) => /^findings: (.+)$/m.exec(out)?.[1] ?? "none";
    const report = review("1", sha(1), {
      fix: R1_FIX,
      rerun: "fix-check",
      findings: file("findings.json", '{"findings":[7]}'),
    });
    run(main, "--report", file("build.txt", BUILD));
    run(main, "--report", file("audit.txt", AUDIT));

    const first = named(run(main, "--report", file("r1.txt", report)));
    rmSync(join(root, "findings.json"));
    const second = named(run(other));

    // why: on Windows git names one folder in its short form (`RUNNER~1`) or its long one, depending
    // on the worktree asked from; only the native call reads both as the same.
    expect(realpathSync.native(second)).toBe(realpathSync.native(first));
    expect(readFileSync(second, "utf8")).toBe('{"findings":[7]}');
  });

  it("as a command, keeps a copy of the reported findings file and names it in the prompts after the report's own is gone, until the PR merges", () => {
    const c = command();
    const reported = c.file("the findings.json", '{"findings":[{"id":"R1"}]}');
    const fixed = { fix: R1_FIX, rerun: "fix-check", findings: `\`${reported}\`.` };
    const prompted = `findings: ${c.kept.replaceAll("\\", "/")}`;
    c.run("7", "--report", c.file("build.txt", BUILD));
    c.run("7", "--report", c.file("audit.txt", AUDIT));

    expect(c.run("7", "--report", c.file("r1.txt", review("1", sha(1), fixed))).stdout).toContain(
      prompted,
    );
    rmSync(reported);
    expect(c.run("7").stdout).toContain(prompted);
    expect(readFileSync(c.kept, "utf8")).toBe('{"findings":[{"id":"R1"}]}');
    expect(c.run("7", "--report", c.file("fix.txt", FIX)).stdout).toContain(prompted);
    const cut = review("fix-check", sha(1), {
      assessment: "incomplete — no lens",
      findings: REPORTED,
    });
    c.run("7", "--report", c.file("cut.txt", transcript(cut, 0)));
    expect(readFileSync(c.kept, "utf8")).toBe('{"findings":[{"id":"R1"}]}');
    const later = review("fix-check", sha(1), { findings: c.kept });
    expect(c.run("7", "--report", c.file("fc.txt", later)).stdout).toContain(
      `--findings ${cited(c.kept.replaceAll("\\", "/"))} --round 1:`,
    );
    expect(existsSync(c.kept)).toBe(true);

    expect(c.run("7", "--report", c.file("gate.txt", "merged #9")).stdout).toBe("done: merged #9");
    expect(existsSync(c.kept)).toBe(false);
  });

  it("as a command, reads a Status written with absolute paths, keeps its findings file, and writes the line back with none", () => {
    const c = command();
    const reported = c.file("findings-old.json", '{"findings":[]}');
    const old = (findings: string) => {
      const state = { v: 1, issue: 7, branch: "task/7", pr: 9, done: "review", mode: "audit" };
      const review = { audited: true, round: "1", commit: sha(1), rerun: "fix-check", findings };
      c.seedStatus(
        `Next: x\nFix:\n- R1 code: /Users/jane/wt/a.ts:3 leaks\nLedger:\n- R1, log /tmp/a/b.log\nState: ${JSON.stringify({ ...state, ...review })}\n`,
      );
    };

    old(reported);
    expect(c.run("7").stdout).toContain(`findings: ${c.kept.replaceAll("\\", "/")}\nfixes:\n`);
    expect(c.status()).toContain(
      "\nFix:\n- R1 code: a.ts:3 leaks\nLedger:\n- R1, log b.log\nState: ",
    );
    expect(readState(c.status()).findings).toBe("deliver-step/9-findings.json");

    rmSync(c.kept);
    old(join(PATHS, "gone", "findings.json"));
    const gone = c.run("7");
    expect(gone.stdout).toMatch(/^note: no findings file at .*gone/);
    expect(gone.stdout).not.toContain("\nfindings: ");
    expect(readState(c.status()).findings).toBeNull();
  });

  it("as a command, refuses another issue's report on a delivery with no state yet, and writes nothing", () => {
    const c = command();
    const other = BUILD.replace(
      "issue: 7  branch: task/7  pr: 9",
      "issue: 8  branch: task/8  pr: 12",
    );

    expect(c.run("7", "--report", c.file("other.txt", other))).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("the report is #8's (PR #12), not #7's (PR #none)"),
    });
    expect([c.pending(7), c.pending(8), c.status()]).toEqual([null, null, ""]);
  });

  it("as a command, sends an ADR PR's review fix run to its fix-check, with no audit", () => {
    const c = command("feature/5-adr", "8", true);
    const adr = (text: string) => text.replace("PR: #9", "PR: #8");
    const fix = FIX.replace(
      "issue: 7  branch: task/7  pr: 9",
      "issue: 5  branch: feature/5-adr  pr: 8",
    );

    expect(c.run("8").stdout).toContain("round: 1");
    c.run(
      "8",
      "--report",
      c.file("r1.txt", adr(review("1", sha(1), { fix: R1_FIX, rerun: "fix-check" }))),
    );

    expect(c.run("8", "--report", c.file("fix.txt", fix)).stdout).toContain(
      "ledger: pr=8 issue=5 stage=review round=fix-check role=reviewer lens=-",
    );
  });

  // why: every flag and every field the script stores, against every event a delivery meets; a
  // cell is the field's value after the event. `same` is the seeded value, kept.
  const SEED = {
    issue: 7,
    branch: "task/7",
    pr: 9,
    base: "task/6",
    stacked: true,
    also: "8",
    noHardware: true,
    hardware: "3",
    decisions: ["the seeded choice"],
    fixRuns: 1,
    progress: false,
    incomplete: { "fix-check": 1 },
    gate: {
      red: 1,
      fixes: 1,
      refusal: "not merged: CI not green on PR #9: x",
      merged: null,
    },
    lane: { runs: 2, fails: 2, fixes: 0, ok: false, known: [] },
    unknown: ["src/u.test.ts > u (CI run 4)"],
    last: "seeded",
    rounds: [`1:${sha(1)}`],
    done: "review",
    mode: "fix",
    round: "1",
    commit: sha(1),
    rerun: "fix-check",
    audited: true,
    built: 2,
  };
  const PRE_PR = {
    ...SEED,
    pr: null,
    done: "build",
    mode: "build",
    round: null,
    rounds: [],
  };
  type Seed = typeof SEED | typeof PRE_PR;
  const FIELDS: Record<string, (s: Seed) => unknown> = {
    base: (s) => s.base,
    stacked: (s) => s.stacked,
    also: (s) => s.also,
    noHardware: (s) => s.noHardware,
    hardware: (s) => s.hardware,
    decisions: (s) => s.decisions,
    fixRuns: (s) => s.fixRuns,
    progress: (s) => s.progress,
    incomplete: (s) => s.incomplete,
    "gate.red": (s) => s.gate.red,
    "gate.fixes": (s) => s.gate.fixes,
    "lane.fails": (s) => s.lane.fails,
    "lane.runs": (s) => s.lane.runs,
    "lane.ok": (s) => s.lane.ok,
    unknown: (s) => s.unknown,
    "last is the seeded one": (s) => s.last === "seeded",
    rounds: (s) => s.rounds,
  };
  const noPr = BUILD.replace("pr: 9", "pr: -");
  const PRE_PR_REFACTOR = {
    ...PRE_PR,
    branch: "refactor/7",
    done: "refactor",
    mode: "refactor",
  };
  const refactorNoPr = implementer("refactor")
    .replace("task/7", "refactor/7")
    .replace("pr: 9", "pr: -");
  // why: what the call prints, for the events whose answer is the point of the row.
  const SAID: Record<string, RegExp> = {
    "a park before the PR": /^park: the build reported no PR$/,
    "a refactor's park before the PR": /^park: the refactor reported no PR$/,
    "--restart before the PR": /\nmode: build\n(?:decision: .*\n)*base: task\/6$/,
  };
  const EVENTS: [
    string,
    Seed,
    (c: ReturnType<typeof command>) => string,
    Record<string, unknown>,
  ][] = [
    [
      "a new report",
      SEED,
      (c) => c.run("7", "--report", c.file("fc.txt", review("fix-check", sha(2)))).stdout,
      {
        decisions: [],
        fixRuns: 0,
        incomplete: {},
        "last is the seeded one": false,
        rounds: [`1:${sha(1)}`, `fix-check:review:${sha(2)}`],
      },
    ],
    [
      "a park before the PR",
      PRE_PR,
      (c) => c.run("7", "--report", c.file("b.txt", noPr)).stdout,
      { decisions: [], "last is the seeded one": false },
    ],
    [
      "a refactor's park before the PR",
      PRE_PR_REFACTOR,
      (c) => c.run("7", "--report", c.file("r.txt", refactorNoPr)).stdout,
      { decisions: [], "last is the seeded one": false },
    ],
    [
      "--decision",
      SEED,
      (c) => c.run("7", "--decision", "a second choice").stdout,
      { decisions: ["the seeded choice", "a second choice"] },
    ],
    ["--fix", SEED, (c) => c.run("7", "--fix", "ci: the runner image").stdout, {}],
    [
      "--restart",
      SEED,
      (c) => c.run("7", "--restart").stdout,
      {
        fixRuns: 0,
        progress: true,
        incomplete: {},
        "gate.red": 0,
        "gate.fixes": 0,
        "lane.fails": 0,
      },
    ],
    [
      "--restart before the PR",
      PRE_PR,
      (c) => c.run("7", "--restart").stdout,
      {
        fixRuns: 0,
        progress: true,
        incomplete: {},
        "gate.red": 0,
        "gate.fixes": 0,
        "lane.fails": 0,
      },
    ],
    [
      "the PR first seen",
      PRE_PR,
      (c) => c.run("7", "--report", c.file("b.txt", BUILD)).stdout,
      { decisions: [], "last is the seeded one": false },
    ],
    [
      "a lane run that failed on the PR's test",
      SEED,
      (c) =>
        c.run(
          "7",
          "--report",
          c.file(
            "hw.txt",
            hardware("fail", "Lines: 3 fail\nEvidence: reach e2e/a.test.ts > a: boom"),
          ),
        ).stdout,
      {
        decisions: [],
        "last is the seeded one": false,
        "lane.fails": 3,
        "lane.runs": 3,
      },
    ],
    [
      "a lane run that failed only on tests that are not the PR's",
      SEED,
      (c) =>
        c.run(
          "7",
          "--report",
          c.file(
            "hw.txt",
            hardware("fail", "Lines: 3 pass\nEvidence: base e2e/b.test.ts > b: boom"),
          ),
        ).stdout,
      {
        decisions: [],
        "last is the seeded one": false,
        "lane.runs": 3,
        "lane.ok": true,
      },
    ],
    [
      "a first lane run that --bail stopped on a test that is not the PR's",
      { ...SEED, lane: { runs: 0, fails: 0, fixes: 0, ok: false, known: [] } },
      (c) =>
        c.run(
          "7",
          "--report",
          c.file(
            "hw.txt",
            hardware("fail", "Lines: 3 not covered\nEvidence: base e2e/b.test.ts > b: boom"),
          ),
        ).stdout,
      { decisions: [], "last is the seeded one": false, "lane.runs": 1 },
    ],
    [
      "the delivery ends",
      SEED,
      (c) => c.run("7", "--report", c.file("g.txt", "merged #9\n")).stdout,
      { decisions: [], "last is the seeded one": false },
    ],
  ];

  it.each(EVENTS)(
    "as a command, keeps or resets each stored field and flag on %s",
    (event, seed, act, changed) => {
      const c = command(seed.branch);
      const text = `State: ${JSON.stringify(seed)}\n`;
      if (seed.pr === null) c.seedPending(7, text);
      else c.seedStatus(text);

      const said = act(c);
      const stored = readState(
        seed.pr === null && event !== "the PR first seen" ? (c.pending(7) ?? "") : c.status(),
      );
      const fields = (s: Seed) =>
        Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f(s)]));

      expect(stored).not.toBeNull();
      expect(fields(stored)).toEqual({ ...fields(seed), ...changed });
      expect(c.pending(7) === null).toBe(seed.pr !== null || event === "the PR first seen");
      if (SAID[event] !== undefined) expect(said).toMatch(SAID[event]);
    },
  );

  it("as a command, starts the budgets a park ended again on --restart: a red gate after its fix, an incomplete review", () => {
    const c = command();
    const red = "not merged: CI not green on PR #9: fail Unit tests;";
    const reach = c.file("reach.txt", "reach src/a.test.ts > frees (CI run 5)\n");
    c.run("7", "--report", c.file("build.txt", BUILD));
    c.run("7", "--report", c.file("audit.txt", AUDIT));
    c.run("7", "--report", c.file("r1.txt", review("1", sha(1))));
    c.run("7", "--report", c.file("g1.txt", red), "--triage-file", reach);
    c.run("7", "--report", c.file("fix.txt", FIX));
    c.run("7", "--report", c.file("fc.txt", review("fix-check", sha(1))));

    expect(c.run("7", "--report", c.file("g2.txt", red)).stdout).toBe(`park: ${red}`);
    expect(c.run("7", "--restart", "--fix", "ci: the runner image").stdout).toContain(
      "fixes:\n  ci: the runner image",
    );
    c.run("7", "--report", c.file("fix2.txt", FIX));
    c.run("7", "--report", c.file("fc2.txt", review("fix-check", sha(1))));
    expect(c.run("7", "--report", c.file("g3.txt", red), "--triage-file", reach).stdout).toContain(
      "mode: fix",
    );

    const incomplete = review("fix-check", sha(1), {
      assessment: "incomplete — the build failed",
    });
    c.run("7", "--report", c.file("fix3.txt", FIX));
    c.run("7", "--report", c.file("inc1.txt", incomplete));
    expect(c.run("7", "--report", c.file("inc.txt", incomplete)).stdout).toMatch(
      /^park: review fix-check is incomplete/,
    );
    expect(c.run("7", "--restart").stdout).toContain("round: fix-check");
  });

  it("exits 1 and writes nothing when the PR's Status cannot be read", () => {
    const dir = mkdtempSync(join(tmpdir(), "deliver-step-gh-"));
    // why: GitHub answers the issue and its PR, then fails the body read issue-body.mjs makes.
    writeFakeCommand(
      dir,
      "gh",
      `#!/usr/bin/env node
const at = process.argv.slice(2).find((a) => a.startsWith("repos/")) ?? "";
if (at.endsWith("/issues/7")) console.log(JSON.stringify({ labels: [{ name: "task:ready" }] }));
else if (at.includes("/pulls?head=")) console.log(JSON.stringify([{ number: 9 }]));
else { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
`,
    );
    const out = spawnSync(
      process.execPath,
      [join(SCRIPTS, "deliver-step.mjs"), "7", "--state-dir", join(dir, "pending")],
      {
        encoding: "utf8",
        env: { ...process.env, ...fakeCommandEnv(dir), GH_REPO: "o/r" },
      },
    );

    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toMatch(/^deliver-step: could not read #9's ### Status: .*HTTP 502/);
    expect(existsSync(join(dir, "pending", "7.md"))).toBe(false);
  });
});
