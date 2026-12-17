import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");

const TRUTH = {
  pr: 7,
  findings: [
    {
      id: "R1",
      role: "code",
      class: "testing 3",
      outcome: "fixed",
      path: "src/a.test.ts",
      round: 1,
    },
    {
      id: "R2",
      role: "claims",
      class: "documentation 7",
      outcome: "fixed",
      path: "docs/a.md",
      round: 1,
    },
  ],
  escaped: [
    {
      bug: 31,
      fix: "f".repeat(40),
      round: "1",
      places: [
        { file: "src/seeds.ts", start: 40, end: 48 },
        { file: "src/delete.ts", start: 10, end: 12 },
      ],
    },
    {
      bug: 32,
      fix: "e".repeat(40),
      round: "1",
      places: [{ file: "src/copy.ts", start: 5, end: 9 }],
    },
    {
      bug: 33,
      fix: "d".repeat(40),
      round: "2",
      places: [{ file: "src/late.ts", start: 1, end: 3 }],
    },
  ],
};

let work: string;
let config: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

// why: the script reads its snapshot beside itself and the truth from origin, so the test gives it a checkout of its own with a local origin.
function checkout(pr: number, truth: object): void {
  const origin = join(work, "..", "origin.git");
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: origin,
    encoding: "utf8",
    input: JSON.stringify(truth),
  }).trim();
  git(origin, "update-ref", `refs/replay/${String(pr)}/truth`, blob);
  writeFileSync(
    join(work, ".agents", "replay", `${String(pr)}.json`),
    JSON.stringify({ pr, issue: null, rounds: { "1": { head: "a", base: "b", baseline: null } } }),
  );
}

function score(pr: number, findings: object[]) {
  const file = join(mkdtempSync(join(tmpdir(), "replay-findings-")), "findings.json");
  writeFileSync(file, JSON.stringify({ findings }));
  const run = spawnSync(
    process.execPath,
    [
      join(work, ".agents", "scripts", "review-score.mjs"),
      "--pr",
      String(pr),
      "--round",
      "1",
      "--findings",
      file,
      "--role",
      "code",
    ],
    { encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: config } },
  );
  const rows = readFileSync(join(work, ".agents", "replay", "results.jsonl"), "utf8");
  return {
    out: run.stdout,
    row: JSON.parse(rows.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>,
  };
}

const finding = (id: string, path: string, outcome = "open") => ({
  id,
  role: "code",
  class: "seed left behind",
  outcome,
  path,
});

const outside = (bug: number, file: string) => ({
  bug,
  fix: "c".repeat(40),
  round: "1",
  outside: true,
  places: [{ file, start: 20, end: 25 }],
});

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "review-score-"));
  config = join(root, "config");
  work = join(root, "work");
  mkdirSync(config);
  mkdirSync(join(root, "origin.git"));
  git(join(root, "origin.git"), "init", "-q", "--bare");
  mkdirSync(join(work, ".agents", "scripts"), { recursive: true });
  mkdirSync(join(work, ".agents", "replay"));
  for (const name of [
    "review-score.mjs",
    "review-metrics.mjs",
    "journal.mjs",
    "token-prices.mjs",
    "transcripts.mjs",
    "cli-args.mjs",
  ]) {
    copyFileSync(join(SCRIPTS, name), join(work, ".agents", "scripts", name));
  }
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", join(root, "origin.git"));
  git(work, "commit", "-q", "--allow-empty", "-m", "start");
  checkout(7, TRUTH);
  checkout(8, { pr: 8, findings: TRUTH.findings });
  checkout(9, {
    ...TRUTH,
    escaped: [...TRUTH.escaped, outside(34, "src/sibling.ts"), outside(35, "src/other.ts")],
  });
});

describe("review-score.mjs", () => {
  it("scores only the bound replay and its independent lens, refusing changed findings without counting replay as delivery", () => {
    const kit = join(work, ".agents");
    cpSync(SCRIPTS, join(kit, "scripts"), { recursive: true });
    cpSync(join(SCRIPTS, "../skills/review"), join(kit, "skills/review"), { recursive: true });
    copyFileSync(join(SCRIPTS, "../model-routing.json"), join(kit, "model-routing.json"));
    const run = (script: string, args: string[], input = "") =>
      execFileSync(process.execPath, [join(kit, "scripts", script + ".mjs"), ...args], {
        cwd: work,
        encoding: "utf8",
        input,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLAUDE_CONFIG_DIR: config },
      });
    const router = (...args: string[]) => run("model-router", args);
    const save = (name: string, text: string) => {
      const file = join(work, name);
      writeFileSync(file, text);
      return file;
    };
    const caps = save(
      "caps",
      JSON.stringify({
        inheritedProviderInstanceId: "codex",
        providers: [
          {
            driverKind: "codex",
            providerInstanceId: "codex",
            canRunChildTask: true,
            constraints: [],
            models: ["gpt-6.2-sol", "gpt-6.3-astra"].map((id) => ({
              id,
              options: [{ id: "reasoningEffort", values: ["medium", "high"] }],
            })),
          },
        ],
      }),
    );
    mkdirSync(join(work, "briefs"));
    for (const [file, text] of Object.entries({
      "briefs/review-code.md": "review",
      "briefs/review-claims.md": "review",
      "test-commands.md": "commands",
      commit: "a",
      base: "b",
      kind: "tests-only",
    }))
      save(file, text);
    const file = save("findings.json", JSON.stringify({ findings: [] }));
    const request = (role: string, ...args: string[]) =>
      JSON.parse(
        run(
          "assignment",
          [role, "--caps", caps, "--route", "openai", ...args],
          `pr: 8\nbranch: refactor/7\nround: 1\ninputs: ${work}\nworktree: ${work}\nreplay: true\ncommit: a\nfindings: ${file}`,
        ),
      );
    const finish = (action: ReturnType<typeof request>, verb: string, text: string) => {
      const {
        id,
        request: { target },
      } = action;
      const taskId = "task-" + id;
      router("bind", id, taskId);
      const result = {
        taskId,
        status: "completed",
        workState: "result_available",
        hasPendingQuestion: false,
        hasPendingChildRuns: false,
        pendingApproval: null,
        model: target.model,
        executedModel: target.model,
        providerInstanceId: "codex",
        options: [{ id: "reasoningEffort", value: target.options.reasoningEffort }],
        summary: `attempt: ${id}\n${text}\nAssessment: complete`,
      };
      return JSON.parse(router(verb, id, save(id, JSON.stringify(result))));
    };
    const parent = request("reviewer");
    const lens = request("code-reviewer", "--review", parent.id);
    const receipt = finish(lens, "finish-lens", "F0").receipt;
    const claims = finish(
      request("claims-reviewer", "--review", parent.id),
      "finish-lens",
      "F0",
    ).receipt;
    finish(parent, "finish-replay", `Workers: ${receipt} ${claims}\nPR: #8  Round: 1  Commit: a`);
    const partial = request("reviewer");
    const one = finish(
      request("code-reviewer", "--review", partial.id),
      "finish-lens",
      "F0",
    ).receipt;
    expect(() => finish(partial, "finish-replay", `Workers: ${one}`)).toThrow(
      /missing independent claims/,
    );
    const evaluate = () =>
      run("review-score", [
        "--attempt",
        parent.id,
        "--pr",
        "8",
        "--round",
        "1",
        "--findings",
        file,
      ]);
    expect(evaluate()).toContain("Replay runs 3");
    expect(JSON.parse(run("review-metrics", ["--routed", "--pr", "8", "--json"])).totals.runs).toBe(
      0,
    );
    save("findings.json", JSON.stringify({ findings: [finding("R1", "src/a.test.ts:9")] }));
    expect(evaluate).toThrow(/findings differ/);
  });
  it("counts an escaped bug as found only when a blocking finding names one of its files and a line or range that overlaps the place", () => {
    const { out, row } = score(7, [
      finding("F1", "src/delete.ts:12"),
      finding("F2", "src/copy.ts:30"),
      finding("F3", "src/copy.ts"),
      finding("F4", "src/copy.ts:6", "nonblocking"),
      finding("F5", "src/a.test.ts:3"),
    ]);

    expect(out).toContain("Escaped bugs: recall 1/2.");
    expect(out).toContain("escaped #31 found by F1");
    expect(out).toContain(
      "ESCAPED #32 missed src/copy.ts:5-9; same file: F2 (other lines), F3 (no line), F4 (nonblocking) (adjudicate)",
    );
    expect(row).toMatchObject({ escapedFound: [31], escapedMissed: [32], escapedRecall: "1/2" });
  });

  it("reports recall on ledger findings apart from the escaped bugs, and a finding that found a bug is not unmatched", () => {
    const { out, row } = score(7, [
      finding("F1", "src/seeds.ts:44-60"),
      finding("F2", "copy.ts:9"),
      finding("F5", "src/a.test.ts:3"),
    ]);

    expect(out).toContain(
      "recall 1/1 defects; 0 unmatched replay findings; 0 hits on known non-defects.",
    );
    expect(out).toContain("Escaped bugs: recall 2/2.");
    expect(row).toMatchObject({ escapedRecall: "2/2", recall: "1/1", unmatched: [] });
  });

  it("prints no escaped line and writes no escaped fields for a snapshot whose truth has no escaped bugs", () => {
    const { out, row } = score(8, [finding("F5", "src/a.test.ts:3"), finding("F6", "src/b.ts:1")]);

    expect(out).toContain("recall 1/1 defects; 1 unmatched replay findings;");
    expect(out).not.toContain("Escaped");
    expect(Object.keys(row).filter((key) => key.startsWith("escaped"))).toEqual([]);
  });

  it("scores a bug outside the reviewed diff by the same rule, and reports it apart from the in-diff escaped bugs", () => {
    const { out, row } = score(9, [
      finding("F1", "src/delete.ts:12"),
      finding("F2", "src/sibling.ts:22"),
      finding("F3", "src/other.ts:22", "nonblocking"),
    ]);

    expect(out).toContain("Escaped bugs: recall 1/2.");
    expect(out).toContain("Outside the diff: recall 1/2.");
    expect(out).toContain("outside #34 found by F2");
    expect(out).toContain("OUTSIDE #35 missed src/other.ts:20-25; same file: F3 (nonblocking)");
    expect(row).toMatchObject({
      escapedFound: [31],
      escapedMissed: [32],
      escapedRecall: "1/2",
      outsideFound: [34],
      outsideMissed: [35],
      outsideRecall: "1/2",
    });
  });

  it("writes no outside fields for a truth whose escaped bugs are all in the diff", () => {
    const { out, row } = score(7, [finding("F1", "src/delete.ts:12")]);

    expect(out).not.toContain("Outside");
    expect(Object.keys(row).filter((key) => key.startsWith("outside"))).toEqual([]);
  });
});
