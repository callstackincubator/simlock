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

describe("codex-hook.mjs", () => {
  it("keeps a verifier's role across opaque Codex calls without granting it to another worker", () => {
    const request = JSON.parse(
      execFileSync(
        process.execPath,
        [join(REPO, ".agents/scripts/assignment.mjs"), "hardware-verifier", "--route", "openai"],
        { cwd: worktree, encoding: "utf8", input: "pr: 9" },
      ),
    );
    const enter = request.prompt
      .join("\n")
      .match(/node \.agents\/scripts\/worker-role\.mjs enter [\w-]+/)?.[0];
    expect(enter).toBeDefined();
    const child = `opaque-${process.pid}-${Date.now()}`;
    const event = { cwd: worktree, session_id: "opaque", agent_type: "default", agent_id: child };
    const before = (command: string, agent_id = child) =>
      hook({
        ...event,
        agent_id,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
      });
    expect(before(enter!).status).toBe(0);
    const lane = "scripts/slow-e2e.sh fixture";
    expect(before(lane).status).toBe(0);
    expect(before(lane, "other").status).toBe(2);
    expect(
      hook({ ...event, hook_event_name: "SubagentStop", last_assistant_message: "done" }).context,
    ).toContain("without your report");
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
