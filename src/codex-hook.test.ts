import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, ".agents", "scripts", "codex-hook.mjs");

let main: string;
let worktree: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

// why: a clone with one worktree, holding the two files the edit hook reads from a checkout.
beforeAll(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-hook-")));
  main = join(root, "main");
  worktree = join(root, "wt");
  mkdirSync(join(main, "docs", "internal", "agent-rules"), { recursive: true });
  mkdirSync(join(main, "src", "core"), { recursive: true });
  writeFileSync(join(main, "docs", "internal", "agent-rules", "always-in-scope.md"), "# Always\n");
  writeFileSync(join(main, "src", "core", "a.ts"), "export {};\n");
  writeFileSync(join(main, "src", "core", "AGENTS.md"), "# Core manual\n");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  git(main, "add", "-A");
  git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  git(main, "worktree", "add", "-q", worktree, "-b", "work");
});

const patch = (...files: string[]) =>
  [
    "*** Begin Patch",
    ...files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`),
    "*** End Patch",
  ].join("\n");

let session = 0;
function hook(input: Record<string, unknown>) {
  session += 1;
  const env = { ...process.env };
  delete env["SIMLOCK_MAIN_CHECKOUT"];
  const out = spawnSync("node", [SCRIPT], {
    encoding: "utf8",
    env,
    input: JSON.stringify({
      session_id: `codex-test-${process.pid}-${session}`,
      turn_id: "t",
      transcript_path: null,
      model: "m",
      ...input,
    }),
  });
  let context = out.stdout.trim();
  try {
    context = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  } catch {}
  return { status: out.status, context, stderr: out.stderr };
}

const edit = (cwd: string, ...files: string[]) =>
  hook({
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: "apply_patch",
    tool_input: { command: patch(...files) },
  });

describe("codex-hook.mjs", () => {
  it("refuses a Codex patch of a tracked file in a main checkout that worktrees share, and lets the same patch through in a worktree with the rules of the path", () => {
    const allowed = edit(worktree, "src/core/a.ts");
    expect(allowed.status).toBe(0);
    expect(allowed.context).toContain("# Always");

    const refused = edit(main, "docs/new.md", "src/core/a.ts");
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain(
      "Refused: this edit is of a tracked file in the main checkout",
    );
  });

  it("sends a module's manual after a Codex patch or command that names a file in it", () => {
    for (const [tool, command] of [
      ["apply_patch", patch("src/core/a.ts")],
      ["Bash", "cat src/core/a.ts"],
    ]) {
      const after = hook({
        cwd: worktree,
        hook_event_name: "PostToolUse",
        tool_name: tool,
        tool_input: { command },
        tool_response: "ok",
      });
      expect(after.context, tool).toContain("# Core manual");
    }
  });

  it("says and stops nothing for an event or a tool it has no script for", () => {
    for (const input of [
      { hook_event_name: "Stop" },
      { hook_event_name: "PreToolUse", tool_name: "mcp__x__y", tool_input: {} },
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi" } },
    ]) {
      expect(hook({ cwd: worktree, ...input })).toMatchObject({ status: 0, context: "" });
    }
  });

  it("is the command of every hook .codex/hooks.json wires, and each wired event and tool has a script", () => {
    const wired = JSON.parse(readFileSync(join(REPO, ".codex", "hooks.json"), "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    const source = readFileSync(SCRIPT, "utf8");

    for (const [event, groups] of Object.entries(wired.hooks)) {
      expect(source, event).toContain(`  ${event}: {`);
      for (const group of groups) {
        for (const tool of (group.matcher ?? "").split("|").filter(Boolean)) {
          expect(source, `${event} ${tool}`).toMatch(
            new RegExp(`${event}: \\{[^}]*\\b${tool}: \\[`),
          );
        }
        for (const one of group.hooks) {
          expect(one.command).toContain("/.agents/scripts/codex-hook.mjs");
        }
      }
    }
  });
});
