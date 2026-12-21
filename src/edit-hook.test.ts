import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, ".agents", "scripts", "edit-hook.mjs");
const RULES = "docs/internal/agent-rules/always-in-scope.md";

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "edit-hook-repo-"));
  mkdirSync(join(root, dirname(RULES)), { recursive: true });
  writeFileSync(join(root, RULES), "# Always in scope\n\n1. THE RULES\n");
  return root;
}

function state(): string {
  return mkdtempSync(join(tmpdir(), "edit-hook-"));
}

function edit(
  dir: string,
  cwd: string,
  file: string,
  who: { agent_id?: string; agent_type?: string } = {},
): string {
  const out = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({
      session_id: "s1",
      ...who,
      cwd,
      tool_name: "Edit",
      tool_input: { file_path: file },
    }),
    encoding: "utf8",
    // why: these cases are about what the hook sends, wherever the suite runs: in the main
    // checkout of a clone that worktrees share, the hook would refuse the edit instead.
    env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, SIMLOCK_MAIN_CHECKOUT: "edit" },
  }).stdout;
  return out === "" ? "" : JSON.parse(out).hookSpecificOutput.additionalContext;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

// why: a worktree can only be cut from a clone that has a commit.
function clone(): string {
  const root = checkout();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

function attempt(
  cwd: string,
  file: string,
  env: NodeJS.ProcessEnv = {},
  who: { agent_id?: string; agent_type?: string } = {},
): { status: number | null; stderr: string } {
  const dir = state();
  const { SIMLOCK_MAIN_CHECKOUT: _ambient, ...clean } = process.env;
  const out = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({
      session_id: "s1",
      ...who,
      cwd,
      tool_name: "Edit",
      tool_input: { file_path: file },
    }),
    encoding: "utf8",
    env: { ...clean, TMPDIR: dir, TEMP: dir, TMP: dir, ...env },
  });
  return { status: out.status, stderr: out.stderr };
}

function skillsNamed(said: string): string[] {
  return [...said.matchAll(/are the `([\w-]+)` skill/g)].map((match) => match[1] ?? "");
}

describe("edit-hook.mjs", () => {
  it("sends the always-in-scope rules of the edited checkout with an agent's first edit, and not again", () => {
    const dir = state();
    const repo = checkout();

    expect(edit(dir, repo, "src/core/a.ts")).toBe(
      `${RULES}, what any change includes without being asked:\n\n# Always in scope\n\n1. THE RULES\n`,
    );
    expect(edit(dir, repo, join(repo, "src/core/b.ts"))).toBe("");
    expect(edit(dir, repo, "src/core/a.ts", { agent_id: "a1" })).toContain("1. THE RULES");
  });

  it("names a skill once to an agent, and again to another agent of the session", () => {
    const dir = state();
    const repo = checkout();

    expect(skillsNamed(edit(dir, repo, "src/a.test.ts"))).toEqual(["write-tests"]);
    expect(edit(dir, repo, "src/b.test.ts")).toBe("");
    expect(skillsNamed(edit(dir, repo, "src/bus/index.ts"))).toEqual(["add-event"]);
    expect(skillsNamed(edit(dir, repo, "src/b.test.ts", { agent_id: "a1" }))).toEqual([
      "write-tests",
    ]);
  });

  it("refuses an edit of a tracked file in the main checkout once a worktree shares the clone, for every agent, and nowhere else", () => {
    const repo = clone();
    const tracked = join(repo, RULES);
    expect(attempt(repo, tracked).status).toBe(0);

    const tree = join(mkdtempSync(join(tmpdir(), "edit-hook-tree-")), "task-1");
    git(repo, "worktree", "add", "-q", "-b", "task/1", tree);

    const refused = attempt(repo, tracked);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain(".agents/scripts/worktree.sh");
    expect(attempt(tree, RULES, {}, { agent_id: "a1", agent_type: "reviewer" }).status).toBe(0);
    expect(attempt(repo, RULES, {}, { agent_id: "a1", agent_type: "reviewer" }).status).toBe(2);
    expect(attempt(tree, join(tree, RULES)).status).toBe(0);
    expect(attempt(repo, join(repo, "notes", "new.md")).status).toBe(0);
    expect(attempt(repo, tracked, { SIMLOCK_MAIN_CHECKOUT: "edit" }).status).toBe(0);
  });
});
