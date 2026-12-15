import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, ".agents", "scripts", "agy-hook.mjs");
const SHIMS = join(REPO, ".agents", "shims");

let main: string;
let worktree: string;
let behind: string;
let brain: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

// why: a clone with one worktree, holding the files the hooks read from a checkout; a clone of it
// that lacks its last commit; and a folder that stands for the one Antigravity keeps its
// conversations in.
beforeAll(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-hook-")));
  main = join(root, "main");
  worktree = join(root, "wt");
  behind = join(root, "behind");
  brain = join(root, "brain");
  mkdirSync(join(main, "docs", "internal", "agent-rules"), { recursive: true });
  mkdirSync(join(main, "src", "core"), { recursive: true });
  writeFileSync(join(main, "docs", "internal", "agent-rules", "always-in-scope.md"), "# Always\n");
  writeFileSync(join(main, "src", "core", "a.ts"), "export {};\n");
  writeFileSync(join(main, "src", "core", "AGENTS.md"), "# Core manual\n");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  git(main, "add", "-A");
  const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q"];
  git(main, ...commit, "-m", "init");
  git(main, "config", "core.autocrlf", "true");
  git(main, "worktree", "add", "-q", worktree, "-b", "work");
  execFileSync("git", ["clone", "-q", main, behind]);
  git(main, ...commit, "--allow-empty", "-m", "later");
});

interface Answer {
  decision?: string;
  reason?: string;
  overwrite?: { CommandLine?: string };
  injectSteps?: { systemMessage: { systemMessage: string } }[];
}

let conversations = 0;
const conversation = () => `agy-test-${process.pid}-${(conversations += 1)}`;

function hook(input: Record<string, unknown>): Answer {
  const id = (input["conversationId"] as string | undefined) ?? conversation();
  const env = { ...process.env };
  delete env["SIMLOCK_MAIN_CHECKOUT"];
  const out = spawnSync("node", [SCRIPT], {
    encoding: "utf8",
    env,
    input: JSON.stringify({
      conversationId: id,
      rootConversationId: id,
      artifactDirectoryPath: join(brain, id),
      transcriptPath: join(brain, id, ".system_generated", "logs", "transcript_full.jsonl"),
      workspacePaths: [input["cwd"]],
      modelName: "m",
      lastUserInput: "",
      ...input,
    }),
  });
  expect(out.status, out.stderr).toBe(0);
  return JSON.parse(out.stdout) as Answer;
}

const tool = (
  event: "PreToolUse" | "PostToolUse",
  name: string,
  args: Record<string, unknown>,
  more: Record<string, unknown> = {},
) =>
  hook({
    cwd: worktree,
    hookEventName: event,
    toolCall: { id: "call_1", name, args },
    stepIdx: 3,
    ...(event === "PostToolUse" && { result: "ok", error: "" }),
    ...more,
  });

// why: what the model is told before its next call, which is where a hook's text arrives.
function told(conversationId: string) {
  const answer = hook({ cwd: worktree, hookEventName: "PreInvocation", conversationId });
  return (answer.injectSteps ?? []).map((step) => step.systemMessage.systemMessage).join("\n");
}

// why: Antigravity's own record of a sub-agent, the one place that names its type.
function subAgent(type: string | null) {
  const root = conversation();
  const child = conversation();
  if (type !== null) {
    const dir = join(brain, root, ".system_generated", "subagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${child}.json`),
      JSON.stringify({ conversationId: child, subagentDescriptor: { typeName: type } }),
    );
  }
  return { conversationId: child, rootConversationId: root };
}

describe("agy-hook.mjs", () => {
  it("denies an Antigravity write or edit of a tracked file in a main checkout that worktrees share, and lets the same one through in a worktree, whose rules reach the model before its next call, once", () => {
    for (const name of ["write_file", "edit_file"]) {
      const conversationId = conversation();
      const allowed = tool(
        "PreToolUse",
        name,
        { Path: join(worktree, "src", "core", "a.ts") },
        { conversationId },
      );
      expect(allowed, name).toEqual({});
      expect(told(conversationId), name).toContain("# Always");
      expect(told(conversationId), name).toBe("");

      const refused = tool("PreToolUse", name, { Path: join(main, "src", "core", "a.ts") });
      expect(refused.decision, name).toBe("deny");
      expect(refused.reason, name).toContain(
        "Refused: this edit is of a tracked file in the main checkout",
      );
    }
  });

  it("sends a module's manual before the model's next call, after an Antigravity command, read, write or edit that names a file in it", () => {
    for (const [name, args] of [
      ["run_command", { CommandLine: "cat src/core/a.ts", WaitMsBeforeAsync: 5000 }],
      ["read_file", { Path: join(worktree, "src", "core", "a.ts") }],
      ["write_file", { Path: join(worktree, "src", "core", "b.ts"), Content: "" }],
      ["edit_file", { Path: join(worktree, "src", "core", "a.ts"), Target: "a" }],
    ] as const) {
      const conversationId = conversation();
      expect(tool("PostToolUse", name, args, { conversationId }), name).toEqual({});
      expect(told(conversationId), name).toContain("# Core manual");
    }
  });

  it("denies the command the tool guard refuses, with the guard's reason", () => {
    const refused = tool("PreToolUse", "run_command", { CommandLine: "git push origin main" });

    expect(refused.decision).toBe("deny");
    expect(refused.reason).toContain("this push lands on `main`");
    expect(refused.overwrite).toBeUndefined();
  });

  it("starts a sub-agent's command with the mark of its type, read from Antigravity's record of it, runs pnpm typecheck in place of its tsc and says so, and sets no timeout on its test run", () => {
    const implementer = subAgent("implementer");
    const run = (CommandLine: string, ids: Record<string, string>) =>
      tool("PreToolUse", "run_command", { CommandLine, WaitMsBeforeAsync: 5000 }, ids);

    expect(run("pnpm test:changed", implementer)).toEqual({
      overwrite: { CommandLine: "export SIMLOCK_GH_AGENT=implementer\npnpm test:changed" },
    });
    expect(told(implementer.conversationId)).toBe("");

    expect(run("pnpm exec tsc --noEmit", { ...implementer, cwd: REPO })).toEqual({
      overwrite: { CommandLine: "export SIMLOCK_GH_AGENT=implementer\npnpm typecheck" },
    });
    expect(told(implementer.conversationId)).toContain("`pnpm typecheck` in place of");

    expect(run("ls", subAgent(null)).overwrite?.CommandLine).toBe(
      "export SIMLOCK_GH_AGENT=agent\nls",
    );
  });

  it("tells a sub-agent that polls in a loop what Antigravity does with a long command, and names no timeout", () => {
    const refused = tool(
      "PreToolUse",
      "run_command",
      { CommandLine: "while ! test -f done; do sleep 5; done" },
      subAgent("implementer"),
    );

    expect(refused.decision).toBe("deny");
    expect(refused.reason).toContain("no loop that sleeps");
    expect(refused.reason).toContain("tells you when it ends");
    expect(refused.reason).not.toContain("timeout");
  });

  it("puts the gh shim first on PATH in a command that names gh or a kit script, a sub-agent's too, and changes no other command", () => {
    const path = `export PATH='${SHIMS}':"$PATH"\n`;
    const run = (CommandLine: string, ids: Record<string, string> = {}) =>
      tool("PreToolUse", "run_command", { CommandLine }, ids);

    expect(run("gh pr view 5")).toEqual({ overwrite: { CommandLine: `${path}gh pr view 5` } });
    expect(run("node .agents/scripts/inbox.mjs")).toEqual({
      overwrite: { CommandLine: `${path}node .agents/scripts/inbox.mjs` },
    });
    expect(run("gh pr view 5", subAgent("reviewer")).overwrite?.CommandLine).toBe(
      `${path}export SIMLOCK_GH_AGENT=reviewer\ngh pr view 5`,
    );
    expect(run("echo high")).toEqual({});
  });

  it("tells a session that starts in a checkout behind main so, in one injected message, and a sub-agent's start nothing", () => {
    const start = hook({ cwd: behind, hookEventName: "SessionStart" });

    expect(start.injectSteps).toHaveLength(1);
    expect(start.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "This checkout (main) is 1 commit behind origin/main",
    );
    expect(hook({ cwd: behind, hookEventName: "SessionStart", ...subAgent("reviewer") })).toEqual(
      {},
    );
  });

  it("answers an empty object to an event or a tool it has no script for, and to input it cannot read", () => {
    for (const input of [
      { hookEventName: "Stop", fullyIdle: true },
      { hookEventName: "PostInvocation" },
      { hookEventName: "PreInvocation" },
      { hookEventName: "PreToolUse", toolCall: { id: "c", name: "call_mcp_tool", args: {} } },
      { hookEventName: "PreToolUse", toolCall: { id: "c", name: "run_command", args: {} } },
      { hookEventName: "PostToolUse", toolCall: { id: "c", name: "read_file" } },
    ]) {
      expect(hook({ cwd: worktree, ...input }), JSON.stringify(input)).toEqual({});
    }
    const unread = spawnSync("node", [SCRIPT], { encoding: "utf8", input: "not json" });
    expect(unread).toMatchObject({ status: 0, stdout: "{}\n" });
  });

  it("is the command of every hook .agents/hooks.json wires, and each wired event and tool has a script", () => {
    interface Group {
      matcher?: string;
      hooks?: { command: string }[];
      command?: string;
    }
    const hooks = JSON.parse(readFileSync(join(REPO, ".agents", "hooks.json"), "utf8")) as Record<
      string,
      Record<string, Group[]>
    >;
    const source = readFileSync(SCRIPT, "utf8");
    // why: a tool's scripts are a key of its event's table in the adapter, `"*"` for every tool.
    const scripted = (event: string, name: string) =>
      new RegExp(`^  ${event}: \\{[^}]*${name === "*" ? '"\\*"' : `\\b${name}`}: \\[`, "m").test(
        source,
      );
    const wired = Object.entries(hooks["simlock"] ?? {}).flatMap(([event, groups]) =>
      groups.map((group) => ({
        event,
        tools: (group.matcher ?? "").split("|").filter(Boolean),
        commands: (group.hooks ?? [group]).map((one) => one.command ?? ""),
      })),
    );

    expect(Object.keys(hooks)).toEqual(["simlock"]);
    expect(wired.length).toBeGreaterThan(0);
    for (const { event, tools, commands } of wired) {
      expect(source, event).toMatch(new RegExp(`^  ${event}: `, "m"));
      expect(
        tools.filter((name) => !scripted(event, name)),
        event,
      ).toEqual([]);
      expect(
        commands.filter((command) => !command.includes("/.agents/scripts/agy-hook.mjs")),
        event,
      ).toEqual([]);
    }
  });
});
