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
  overwrite?: { CommandLine?: string; Prompt?: string };
  injectSteps?: { systemMessage: { systemMessage: string } }[];
}

let conversations = 0;
const conversation = () => `agy-test-${process.pid}-${(conversations += 1)}`;

function hook(input: Record<string, unknown>, limits: Record<string, string> = {}): Answer {
  const id = (input["conversationId"] as string | undefined) ?? conversation();
  const env = { ...process.env, ...limits };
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

// why: a conversation as Antigravity logs it: the message that started the agent, then one model
// step per tool call.
function logged(conversationId: string, prompt: string, calls: [string, object][]) {
  const dir = join(brain, conversationId, ".system_generated", "logs");
  const system = (text: string) => ({
    type: "SYSTEM_MESSAGE",
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`,
  });
  const steps = [
    system("The following system message was injected by a SessionStart hook:\nA plug-in's word."),
    system(
      `[Message] timestamp=2026-12-15T16:40:07Z sender=p priority=MESSAGE_PRIORITY_HIGH content=${prompt}`,
    ),
    ...calls.map(([name, args]) => ({ type: "PLANNER_RESPONSE", tool_calls: [{ name, args }] })),
    { type: "PLANNER_RESPONSE", content: "Done.", input_tokens: 2_000, output_tokens: 0 },
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "transcript_full.jsonl"),
    steps.map((step, at) => `${JSON.stringify({ step_index: at, ...step })}\n`).join(""),
  );
}

function stops(ids: Record<string, string>, more: Record<string, unknown> = {}) {
  return hook({
    cwd: worktree,
    hookEventName: "Stop",
    fullyIdle: true,
    continuationActive: false,
    executionNum: 0,
    terminationReason: "NO_TOOL_CALL",
    ...ids,
    ...more,
  });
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

  it("checks the agent an Antigravity call starts as the tool guard checks Claude Code's: a stage agent with a workspace of its own or a model is denied in Antigravity's words, an implementer's prompt gets its ledger tag and its brief, and a sub-agent's helper needs no foreground", () => {
    const build = readFileSync(join(REPO, ".agents", "briefs", "implement-build.md"), "utf8");
    const prompt = "issue: 966\nmode: build";
    const start = (args: Record<string, unknown>, ids: Record<string, string> = {}) =>
      tool("PreToolUse", "invoke_subagent", { Role: "Builder", Prompt: prompt, ...args }, ids);

    const own = start({ TypeName: "implementer", Workspace: "branch" });
    expect(own.decision).toBe("deny");
    expect(own.reason).toContain('pass no `Workspace: "branch"` to the implementer');
    const model = start({ TypeName: "implementer", Model: "pro" });
    expect(model.decision).toBe("deny");
    expect(model.reason).toContain("pass no `Model` to the implementer");

    const conversationId = conversation();
    const tag = "ledger: pr=- issue=966 stage=build round=- role=implementer lens=-";
    expect(
      start(
        { TypeName: "implementer", Model: "inherit", Workspace: "inherit" },
        { conversationId },
      ),
    ).toEqual({ overwrite: { Prompt: `${tag}\n${prompt}\nbrief:\n${build}` } });
    expect(told(conversationId)).toContain("The tool guard set this prompt's first line");

    expect(start({ TypeName: "research" }, subAgent("implementer"))).toEqual({});
    expect(tool("PreToolUse", "invoke_subagent", { TypeName: "implementer" })).toEqual({});
  });

  it("sends a stage sub-agent back while the last message it sent its parent is not its report block, lets it stop once it is or while something it started still runs, and drops the refusals after eight for one agent", () => {
    const verifier = subAgent("hardware-verifier");
    const send = (Message: string): [string, object] => [
      "send_message",
      { Message, Recipient: "p" },
    ];

    logged(verifier.conversationId, "pr: 5", [
      send("PR: #5  Hardware: pass"),
      send("Anything else?"),
    ]);
    expect(stops(verifier, { fullyIdle: false })).toEqual({});
    for (let refusal = 1; refusal <= 8; refusal += 1) {
      const answer = stops(verifier, { continuationActive: refusal > 1 });
      expect(answer.decision, `refusal ${refusal}`).toBe("continue");
      expect(answer.reason).toContain("report block");
      expect(answer.reason).toContain("`send_message`");
    }
    expect(stops(verifier)).toEqual({});

    const reported = subAgent("hardware-verifier");
    logged(reported.conversationId, "pr: 5", [send("On it."), send("PR: #5  Hardware: pass")]);
    expect(stops(reported)).toEqual({});

    const unsent = subAgent("hardware-verifier");
    logged(unsent.conversationId, "pr: 5", [
      ["run_command", { CommandLine: "echo PR: #5  Hardware: pass" }],
    ]);
    expect(stops(unsent).decision).toBe("continue");

    const helper = subAgent("research");
    logged(helper.conversationId, "find x", [send("Found.")]);
    expect(stops(helper)).toEqual({});
  });

  it("reads a reviewer's own conversation for its round and the lens agents it started: a round 1 by its prompt that started none is sent back to start them, and one that started one may stop", () => {
    writeFileSync(join(worktree, "findings.json"), '{"findings": []}');
    const prompt =
      "ledger: pr=65 issue=- stage=review round=1 role=reviewer lens=-\npr: 65\nround: 1";
    // why: the report names another round than the prompt, so the round in the refusal is the prompt's.
    const report = `PR: #65  Round: 2  Kind: full  Commit: 1596046\nAssessment: complete\nRisk: routine\nSpec review: 0 findings (0 blocking)  Code review: 0 findings (0 blocking)  Claims review: 1 findings (1 blocking)\nRerun: fix-check\nFindings file: findings.json`;
    const send: [string, object] = ["send_message", { Message: report, Recipient: "p" }];

    const alone = subAgent("reviewer");
    logged(alone.conversationId, prompt, [send]);
    const answer = stops(alone);
    expect(answer.decision).toBe("continue");
    expect(answer.reason).toContain("Round 1 ran no lens: spawn the lenses this round owes");

    const led = subAgent("reviewer");
    logged(led.conversationId, prompt, [
      ["invoke_subagent", { TypeName: "claims-reviewer", Prompt: "inputs: /tmp/review-65" }],
      send,
    ]);
    expect(stops(led)).toEqual({});
  });

  it("holds an Antigravity sub-agent to its budget on every tool it calls, by the tokens its own conversation logs, and still lets it commit and send its report", () => {
    const agent = subAgent("implementer");
    logged(agent.conversationId, "issue: 5", []);
    const limit = { CLAUDE_BUDGET_AGENT_TOKENS: "1000" };
    const calls = (name: string, args: Record<string, unknown>, ids = agent) =>
      hook(
        { cwd: worktree, hookEventName: "PreToolUse", toolCall: { id: "c", name, args }, ...ids },
        limit,
      );

    for (const [name, args] of [
      ["run_command", { CommandLine: "pnpm test:changed" }],
      ["read_file", { Path: join(worktree, "src", "core", "a.ts") }],
      ["search_web", { Query: "x" }],
    ] as const) {
      const over = calls(name, args);
      expect(over.decision, name).toBe("deny");
      expect(over.reason, name).toContain("Budget limit reached: this agent");
    }
    expect(calls("run_command", { CommandLine: "git commit -m wip" }).decision).toBeUndefined();
    expect(calls("send_message", { Message: "issue: 5", Recipient: "p" })).toEqual({});
    expect(calls("search_web", { Query: "x" }, subAgent("implementer"))).toEqual({});
  });

  it("checks a command in the folder the call names, when it names one", () => {
    const run = (more: Record<string, unknown>) =>
      tool(
        "PreToolUse",
        "run_command",
        { CommandLine: "pnpm exec tsc --noEmit", ...more },
        subAgent("implementer"),
      );

    expect(run({ Cwd: REPO }).overwrite?.CommandLine).toContain("pnpm typecheck");
    expect(run({}).decision).toBe("deny");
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
