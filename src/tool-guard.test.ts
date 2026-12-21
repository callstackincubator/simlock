import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "tool-guard.mjs",
);

function call(input: object): { status: number | null; stderr: string } {
  const result = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}
const FOOTER = "*Written by an agent.*";
const LEDGER = "ledger: pr=975 issue=966 stage=build round=- role=implementer lens=-";

// why: the timeout is set so each case meets the one rule it names, not the test-run timeout.
function bash(
  command: string,
  agentId: string | null = "a1",
  agentType = "reviewer",
  extra: { cwd?: string; timeout?: number } = {},
) {
  return call({
    tool_name: "Bash",
    tool_input: { command, timeout: extra.timeout ?? 600000 },
    ...(extra.cwd !== undefined && { cwd: extra.cwd }),
    ...(agentId && { agent_id: agentId, agent_type: agentType }),
  });
}

// why: a push's target depends on the branch, its upstream and `push.default`, so each case
// gets a repository of its own; nothing is ever pushed.
function checkout(branch: string, config: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-guard-repo-"));
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  for (const [key, value] of Object.entries({
    "push.default": "simple",
    ...config,
  }))
    execFileSync("git", ["-C", dir, "config", key, value]);
  return slashed(dir);
}

// why: how the branch of the 2026-11-20 push stood: cut from `origin/main`, so it tracked it,
// on a machine whose `push.default` is `upstream`.
function tracksMain(branch: string, pushDefault = "upstream"): string {
  return checkout(branch, {
    "push.default": pushDefault,
    [`branch.${branch}.remote`]: "origin",
    [`branch.${branch}.merge`]: "refs/heads/main",
  });
}

function agent(toolInput: object, agentId: string | null = null) {
  return call({
    tool_name: "Agent",
    tool_input: toolInput,
    ...(agentId && { agent_id: agentId }),
  });
}

// why: a command line names a path with "/" on every host, as a shell does; the guard reads "\\"
// as an escape.
function slashed(path: string): string {
  return path.replaceAll("\\", "/");
}

function bodyFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "tool-guard-")), "body.md");
  writeFileSync(file, body);
  return slashed(file);
}

const OK = { status: 0, stderr: "" };

describe("tool-guard.mjs", () => {
  it("lets a worker run a focused test and refuses the full suite", () => {
    expect(bash("pnpm exec vitest run --project unit src/a.test.ts").status).toBe(0);
    expect(bash("pnpm test").status).toBe(2);
  });

  it("lets the main session run a check, as a routine does", () => {
    expect(bash("pnpm mutate origin/main", null)).toEqual({
      status: 0,
      stderr: "",
    });
  });

  it("refuses the push that landed on main on 2026-11-20, from a sub-agent and from the main session", () => {
    const cwd = tracksMain("bug/1790-repro");
    const command = "git push -u origin bug/1790-repro 2>&1 | tail -8";

    for (const agentId of ["a1", null]) {
      const result = bash(command, agentId, "bug-triager", { cwd });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("this push lands on `main`");
    }
  });

  it("refuses a sub-agent's PR that is not a draft, or comes from a -repro branch, and its gh pr ready", () => {
    const body = bodyFile(`Closes #1\n\n${FOOTER}\n`);
    const repro = slashed(mkdtempSync(join(tmpdir(), "tool-guard-repro-")));
    execFileSync("git", ["init", "-q", "-b", "bug/5-repro", repro]);
    // why: a triage runs these tests from a `-repro` branch (#2338), so no case may take its
    // verdict from the folder they run in.
    const home = process.cwd();
    onTestFinished(() => process.chdir(home));
    process.chdir(repro);

    expect(
      bash(`gh pr create --title x --body-file ${body}`, "a1", "implementer").stderr,
    ).toContain("every PR starts in draft");
    expect(
      bash("gh api -X POST repos/o/r/pulls -f title=x -f head=task/1 -f base=main", "a1").stderr,
    ).toContain("every PR starts in draft");
    expect(bash("gh pr ready 975", "a1", "implementer").stderr).toContain(
      "only the orchestrator marks a PR ready",
    );
    expect(
      bash(`gh pr create --draft --head bug/5-repro --body-file ${body}`, "a1", "bug-triager", {
        cwd: checkout("task/1"),
      }).stderr,
    ).toContain("opens no pull request");
    expect(
      bash(`gh pr create --draft --body-file ${body}`, "a1", "bug-triager", {
        cwd: repro,
      }).stderr,
    ).toContain("opens no pull request");

    expect(
      bash(`gh pr create --draft --title x --body-file ${body}`, "a1", "implementer", {
        cwd: checkout("task/1"),
      }),
    ).toEqual(OK);
    expect(
      bash("gh api -X POST repos/o/r/pulls -f title=x -f head=task/1 -F draft=true", "a1"),
    ).toEqual(OK);
    expect(bash("gh pr ready 975", null)).toEqual(OK);
  });

  it("keeps the same general helper off devices unless its own assignment is for hardware", () => {
    const dir = mkdtempSync(join(tmpdir(), "assignment-"));
    const transcript = join(dir, "worker.jsonl");
    function assigned(stage: string, role: string) {
      writeFileSync(
        transcript,
        JSON.stringify({
          type: "user",
          message: {
            content: `ledger: pr=1 issue=2 stage=${stage} round=- role=${role} lens=-\nassignment: ${role}`,
          },
        }),
      );
      return call({
        tool_name: "Bash",
        agent_id: "a1",
        agent_type: "general-purpose",
        agent_transcript_path: transcript,
        tool_input: { command: "scripts/slow-e2e.sh check" },
      });
    }
    expect(assigned("build", "implementer").status).toBe(2);
    expect(assigned("hardware-fix", "implementer").status).toBe(0);
    expect(assigned("hardware", "hardware-verifier").status).toBe(0);
    expect(assigned("review", "reviewer").status).toBe(2);
    const root = (command: string) =>
      call({ tool_name: "Bash", transcript_path: transcript, tool_input: { command } });
    expect(root("gh pr ready 1").status).toBe(2);
    expect(root("git switch main").status).toBe(2);
    expect(root("scripts/slow-e2e.sh check").status).toBe(2);
    expect(agent({ subagent_type: "general-purpose", prompt: LEDGER }).status).toBe(2);
  });

  it("requires the selected profile's advanced model on a strict diff outside replay", () => {
    const inputs = mkdtempSync(join(tmpdir(), "tool-guard-inputs-"));
    const plain = join(inputs, "plain");
    const strict = join(inputs, "strict");
    const later = join(inputs, "later");
    for (const [dir, path, patch] of [
      [plain, "src/cli/main.ts", "diff.patch"],
      [strict, "src/leasing/wait-queue.ts", "diff.patch"],
      [later, "src/leasing/wait-queue.ts", "fix.patch"],
    ] as const) {
      mkdirSync(dir);
      writeFileSync(join(dir, patch), `diff --git a/${path} b/${path}\n+x\n`);
    }
    const lens = (dir: string, model?: string, stage = "review", profile = "balanced") =>
      agent(
        {
          subagent_type: "general-purpose",
          ...(model !== undefined && { model }),
          run_in_background: false,
          prompt: `ledger: pr=975 issue=966 stage=${stage} round=1 role=code lens=both\nassignment: code-reviewer\nRouting: ${profile} (advanced)\ninputs: ${dir}`,
        },
        "a1",
      );

    expect(lens(strict, "sonnet").stderr).toContain("`src/leasing/wait-queue.ts`");
    expect(lens(later, "sonnet").stderr).toContain("`src/leasing/wait-queue.ts`");
    expect(lens(strict, "opus")).toEqual(OK);
    expect(lens(strict, "gpt-6.3-astra", "review", "openai")).toEqual(OK);
    expect(lens(strict, "opus", "review", "openai").status).toBe(2);
    expect(lens(strict).status).toBe(2);
    expect(lens(strict, "sonnet", "replay")).toEqual(OK);
    expect(lens(plain, "sonnet")).toEqual(OK);
  });
});
