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
  it("returns the private catalog path for a T3 capabilities call", () => {
    const capabilities = { parentThreadId: "parent", providers: [] };
    const result = hook({
      cwd: worktree,
      hook_event_name: "PostToolUse",
      tool_name: "mcp__t3_code__orchestrator_capabilities",
      tool_input: {},
      tool_response: { structuredContent: capabilities },
    });
    const saved = JSON.parse(result.context);
    expect(saved.flag).toBe("--caps");
    expect(JSON.parse(readFileSync(saved.file, "utf8"))).toEqual(capabilities);
  });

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

  it("requires a fresh context even when Codex hides the worker assignment", () => {
    const spawn = (toolInput: Record<string, unknown>) =>
      hook({
        cwd: worktree,
        hook_event_name: "PreToolUse",
        tool_name: "collaborationspawn_agent",
        tool_input: { task_name: "t", message: "gAAAA", ...toolInput },
      });

    expect(spawn({ agent_type: "reviewer", fork_turns: "none" }).status).toBe(0);
    for (const forked of [{ fork_turns: "all" }, {}]) {
      const refused = spawn({ agent_type: "reviewer", ...forked });
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain('start the `reviewer` agent with `fork_turns: "none"`');
    }
    expect(spawn({ agent_type: "explorer" }).status).toBe(2);
    expect(spawn({}).status).toBe(2);
    expect(spawn({ fork_turns: "none" }).status).toBe(0);
  });

  it("checks literal GitHub bodies and worker label changes before the shell even without the GitHub shim on PATH", () => {
    const before = (command: string) =>
      hook({
        cwd: worktree,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        agent_id: "writer",
        agent_type: "default",
        tool_input: { command },
      });
    writeFileSync(join(worktree, "comment.md"), "Done.\r\n\r\n*Written by an agent.*\r\n");
    expect(before("gh issue comment 7 --body-file comment.md").status).toBe(0);
    writeFileSync(join(worktree, "comment.md"), "Done.");
    expect(before("gh issue comment 7 --body-file comment.md").status).toBe(2);
    expect(before("gh issue comment 7 --body 'Done.'").status).toBe(2);
    expect(before("gh issue edit 7 --remove-label fast-track").status).toBe(2);
  });

  it("repairs nothing in a Codex sub-agent's call: its test run gets no note, and its tsc is refused as a check", () => {
    const bash = (command: string) =>
      hook({
        cwd: worktree,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        agent_id: "c1",
        agent_type: "implementer",
      });

    expect(bash("pnpm test:changed")).toMatchObject({ status: 0, context: "" });
    const refused = bash("pnpm exec tsc --noEmit");
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("pnpm typecheck");
  });

  it("hands Codex the report guard's refusal of a stage agent's stop, lets a report through, and drops the refusals after eight for one agent", () => {
    const agent = `c-${process.pid}-${Date.now()}`;
    const stop = (message: string) =>
      hook({
        cwd: worktree,
        hook_event_name: "SubagentStop",
        agent_id: agent,
        agent_type: "hardware-verifier",
        stop_hook_active: false,
        last_assistant_message: message,
      });

    expect(stop("PR: #5  Hardware: pass")).toMatchObject({ status: 0, context: "" });
    for (let refusal = 1; refusal <= 8; refusal += 1) {
      const answer = JSON.parse(stop("still waiting for the lane").context);
      expect(answer.decision, `refusal ${refusal}`).toBe("block");
      expect(answer.reason).toContain("report block");
    }
    expect(stop("still waiting for the lane")).toMatchObject({ status: 0, context: "" });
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
