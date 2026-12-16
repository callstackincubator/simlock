import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BASH } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "budget-guard.mjs",
);
const HOUR = 3_600_000;

/**
 * why: Runs the hook once for a session with an empty transcript and a one-hour time limit, from a
 * saved state of `activeMs` active time and a last tool call `sinceLastCallMs` ago. The hook
 * runs under its own `sh`, in its own process group: at its hard limit it kills its parent's
 * group, which must never be the test runner.
 */
async function call(activeMs: number, sinceLastCallMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-"));
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, "");
  const stateFile = join(dir, "claude-budget-s1.json");
  writeFileSync(
    stateFile,
    JSON.stringify({ activeMs, lastSeen: Date.now() - sinceLastCallMs, files: {} }),
  );
  // why: The trailing `exit` keeps sh from exec-ing node, so sh stays the hook's parent.
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, SCRIPT], {
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "1",
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({ transcript_path: transcript, session_id: "s1", tool_name: "Read" }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { activeMs: number };
  return { status, stderr, activeMs: state.activeMs };
}

describe("budget-guard time limit", () => {
  it("counts a gap of a few seconds between tool calls as run time, and blocks the call once active time passes the limit", async () => {
    const result = await call(HOUR - 1_000, 5_000);
    expect(result.activeMs).toBeGreaterThanOrEqual(HOUR + 4_000);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Budget limit reached");
  });

  it("does not count a gap of over 30 minutes between tool calls, so a session idle overnight is not stopped", async () => {
    const result = await call(HOUR - 1_000, 8 * HOUR);
    expect(result.activeMs).toBe(HOUR - 1_000);
    expect(result.status).toBe(0);
  });
});

async function callAsAgent(agent: string, tool: string, command?: string) {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-"));
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, "");
  mkdirSync(join(dir, "session", "subagents"), { recursive: true });
  const usage = { input_tokens: 2_000, output_tokens: 0 };
  writeFileSync(
    join(dir, "session", "subagents", "agent-a1.jsonl"),
    JSON.stringify({ message: { id: "m1", usage } }) + "\n",
  );
  writeFileSync(join(dir, "session", "subagents", "agent-a2.jsonl"), "");
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, SCRIPT], {
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "0",
      CLAUDE_BUDGET_AGENT_TOKENS: "1000",
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({
      transcript_path: transcript,
      session_id: "s1",
      agent_id: agent,
      tool_name: tool,
      tool_input: command === undefined ? {} : { command },
    }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stderr };
}

describe("budget-guard agent limit", () => {
  it("blocks a tool call of the sub-agent past its own limit, and lets another sub-agent run", async () => {
    const over = await callAsAgent("a1", "Read");
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("this agent used");

    expect((await callAsAgent("a2", "Read")).status).toBe(0);
  });

  it("lets the sub-agent past its limit commit and push its work", async () => {
    expect((await callAsAgent("a1", "Bash", "cd /w && git push")).status).toBe(0);
    expect((await callAsAgent("a1", "Bash", "pnpm test:changed")).status).toBe(2);
  });
});

async function callOnTranscript(lines: readonly string[], command: string, turns = "0") {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-"));
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, "");
  mkdirSync(join(dir, "session", "subagents"), { recursive: true });
  writeFileSync(join(dir, "session", "subagents", "agent-a1.jsonl"), lines.join("\n") + "\n");
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, SCRIPT], {
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "0",
      CLAUDE_BUDGET_AGENT_TOKENS: "0",
      CLAUDE_BUDGET_AGENT_TURNS: turns,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({
      transcript_path: transcript,
      session_id: "s1",
      agent_id: "a1",
      tool_name: "Bash",
      tool_input: { command },
    }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stderr };
}

const turn = (id: string, command: string) =>
  JSON.stringify({
    type: "assistant",
    message: {
      id,
      model: "m",
      usage: { input_tokens: 1 },
      content: [{ type: "tool_use", id: `t-${id}`, name: "Bash", input: { command } }],
    },
  });
const result = (id: string, text: string) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: `t-${id}`, content: text }] },
  });

describe("budget-guard turn cap and stall check", () => {
  it("blocks a sub-agent at its turn limit, counting a message split over several lines once", async () => {
    const lines = [turn("m1", "ls"), turn("m1", "ls"), result("m1", "a"), turn("m2", "pwd")];
    const under = await callOnTranscript(lines, "git status", "3");
    expect(under.status).toBe(0);

    const over = await callOnTranscript(lines, "git status", "2");
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("took 2 turns of its 2");
  });

  it("blocks the same Bash command after it ran twice with the same result, and not after different results or a different command", async () => {
    const same = [turn("m1", "ls"), result("m1", "a\nb"), turn("m2", "ls"), result("m2", "a\nb")];
    const stalled = await callOnTranscript(same, "ls");
    expect(stalled.status).toBe(2);
    expect(stalled.stderr).toContain("Stall");

    expect((await callOnTranscript(same, "ls -l")).status).toBe(0);

    const differ = [turn("m1", "ls"), result("m1", "a"), turn("m2", "ls"), result("m2", "b")];
    expect((await callOnTranscript(differ, "ls")).status).toBe(0);
  });
});

// why: a Codex session as its rollouts record it: the session's file and the files of two
// sub-agents, c1 holding the given records and c2 none. The call is made by `agent`, or by the
// session itself when `agent` is null.
async function callOnRollout(
  agent: string | null,
  records: readonly object[],
  command: string,
  limits: Record<string, string>,
) {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-codex-"));
  const rollout = (id: string, lines: readonly object[]) => {
    const file = join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    const all = [{ type: "session_meta", payload: { session_id: "s1", id } }, ...lines];
    writeFileSync(file, all.map((line) => JSON.stringify(line)).join("\n") + "\n");
    return file;
  };
  const files: Record<string, string> = {
    s1: rollout("s1", agent === null ? records : []),
    c1: rollout("c1", agent === null ? [] : records),
    c2: rollout("c2", []),
  };
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, SCRIPT], {
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "0",
      CLAUDE_BUDGET_AGENT_TOKENS: "0",
      CLAUDE_BUDGET_AGENT_TURNS: "0",
      ...limits,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({
      transcript_path: files[agent ?? "s1"],
      session_id: "s1",
      ...(agent !== null && { agent_id: agent, agent_type: "implementer" }),
      tool_name: "Bash",
      tool_input: { command },
    }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stderr };
}

const response = (id: string, inputTokens: number) => ({
  type: "token_usage_record",
  payload: { response_id: id, model: "gpt-x", usage: { input_tokens: inputTokens } },
});
const shell = (id: string, command: string, seconds: string, output: string) => [
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: id,
      input: `const r = await tools.exec_command({cmd:${JSON.stringify(command)}}); text(r.output);`,
    },
  },
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: id,
      output: [
        { type: "input_text", text: `Script completed\nWall time ${seconds} seconds\nOutput:\n` },
        { type: "input_text", text: output },
      ],
    },
  },
];

describe("budget-guard on a Codex session", () => {
  it("holds a Codex sub-agent to its own limit by its own rollout, and lets another sub-agent of the session run", async () => {
    const limit = { CLAUDE_BUDGET_AGENT_TOKENS: "1000" };
    const used = [response("r1", 2_000)];

    const over = await callOnRollout("c1", used, "pnpm test:changed", limit);
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("Budget limit reached: this agent");
    expect((await callOnRollout("c2", used, "pnpm test:changed", limit)).status).toBe(0);
  });

  it("blocks a Codex command that ran twice with the same result, whatever each run took and whatever chunk id it got, and not after different results", async () => {
    const same = [...shell("k1", "ls", "0.1", "a\nb"), ...shell("k2", "ls", "0.4", "a\nb")];
    const stalled = await callOnRollout("c1", same, "ls", {});
    expect(stalled.status).toBe(2);
    expect(stalled.stderr).toContain("Stall");

    const whole = (chunk: string, seconds: number) =>
      JSON.stringify({ chunk_id: chunk, wall_time_seconds: seconds, exit_code: 0, output: "a" });
    const printed = [
      ...shell("k1", "ls", "0.1", whole("21037b", 0.0000025)),
      ...shell("k2", "ls", "0.1", whole("3af519", 2.6e-6)),
    ];
    expect((await callOnRollout("c1", printed, "ls", {})).status).toBe(2);

    const differ = [...shell("k1", "ls", "0.1", "a"), ...shell("k2", "ls", "0.1", "b")];
    expect((await callOnRollout("c1", differ, "ls", {})).status).toBe(0);
  });

  it("blocks a Codex session past its hard limit as it does past the soft one, and kills nothing", async () => {
    const limit = { CLAUDE_BUDGET_TOKENS: "1000" };

    expect((await callOnRollout(null, [response("r1", 900)], "ls", limit)).status).toBe(0);
    const over = await callOnRollout(null, [response("r1", 5_000)], "ls", limit);
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("Budget limit reached: this session");
    expect(over.stderr).not.toContain("killing session");
  });
});

// why: an Antigravity session as it is logged: the session's conversation with a record of two
// sub-agents, c1's log holding the given steps and c2's none. The call is made by `agent`, or
// by the session itself when `agent` is null.
async function callOnConversation(
  agent: string | null,
  steps: readonly object[],
  command: string,
  limits: Record<string, string>,
) {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-agy-"));
  const log = (id: string, lines: readonly object[]) => {
    const folder = join(dir, "conversations", id, ".system_generated");
    mkdirSync(join(folder, "logs"), { recursive: true });
    const file = join(folder, "logs", "transcript_full.jsonl");
    writeFileSync(
      file,
      lines.map((l, at) => JSON.stringify({ step_index: at, ...l })).join("\n") + "\n",
    );
    return file;
  };
  const files: Record<string, string> = {
    s1: log("s1", agent === null ? steps : []),
    c1: log("c1", agent === null ? [] : steps),
    c2: log("c2", []),
  };
  const records = join(dir, "conversations", "s1", ".system_generated", "subagents");
  mkdirSync(records);
  for (const id of ["c1", "c2"]) {
    writeFileSync(join(records, `${id}.json`), JSON.stringify({ conversationId: id }));
  }
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, SCRIPT], {
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "0",
      CLAUDE_BUDGET_AGENT_TOKENS: "0",
      CLAUDE_BUDGET_AGENT_TURNS: "0",
      ...limits,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({
      transcript_path: files[agent ?? "s1"],
      session_id: "s1",
      ...(agent !== null && { agent_id: agent, agent_type: "implementer" }),
      tool_name: "Bash",
      tool_input: { command },
    }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stderr };
}

const modelCall = (inputTokens: number, ...commands: string[]) => ({
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  model: "gem-a",
  input_tokens: inputTokens,
  output_tokens: 0,
  tool_calls: commands.map((CommandLine) => ({ name: "run_command", args: { CommandLine } })),
});
const ran = (second: string, output: string) => ({
  type: "GENERIC",
  source: "MODEL",
  content: `Created At: 2026-12-15T17:40:${second}+01:00\nCompleted At: 2026-12-15T17:40:${second}+01:00\nCommand exited with code 0.\n\nCommand output:\n${output}`,
});

describe("budget-guard on an Antigravity session", () => {
  it("holds an Antigravity sub-agent to its own limit by its own conversation, and lets another sub-agent of the session run", async () => {
    const limit = { CLAUDE_BUDGET_AGENT_TOKENS: "1000" };
    const used = [modelCall(2_000)];

    const over = await callOnConversation("c1", used, "pnpm test:changed", limit);
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("Budget limit reached: this agent");
    expect((await callOnConversation("c2", used, "pnpm test:changed", limit)).status).toBe(0);
  });

  it("blocks an Antigravity command that ran twice with the same result, whenever each ran and with another call's result between, and not after different results", async () => {
    const same = [
      modelCall(10, "ls"),
      ran("11", "a\nb"),
      modelCall(10, "pwd", "ls"),
      ran("15", "/x"),
      ran("16", "a\nb"),
    ];
    const stalled = await callOnConversation("c1", same, "ls", {});
    expect(stalled.status).toBe(2);
    expect(stalled.stderr).toContain("Stall");

    const differ = [modelCall(10, "ls"), ran("11", "a"), modelCall(10, "ls"), ran("15", "b")];
    expect((await callOnConversation("c1", differ, "ls", {})).status).toBe(0);
  });

  it("blocks an Antigravity session past its hard limit as it does past the soft one, and kills nothing", async () => {
    const limit = { CLAUDE_BUDGET_TOKENS: "1000" };

    expect((await callOnConversation(null, [modelCall(900)], "ls", limit)).status).toBe(0);
    const over = await callOnConversation(null, [modelCall(5_000)], "ls", limit);
    expect(over.status).toBe(2);
    expect(over.stderr).toContain("Budget limit reached: this session");
    expect(over.stderr).not.toContain("killing session");
  });
});

/**
 * why: The exemption file sits in the git common dir of the clone the script is in, so each test
 * runs a copy of the guard inside a fresh repository and never reads or writes this clone's file.
 */
function repoWithGuard() {
  const dir = mkdtempSync(join(tmpdir(), "budget-guard-"));
  spawnSync("git", ["init", "-q", dir]);
  const scripts = join(dir, ".agents", "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const name of ["budget-guard.mjs", "usage.mjs", "awake.mjs", "agy-transcript.mjs"])
    copyFileSync(join(dirname(SCRIPT), name), join(scripts, name));
  return { dir, script: join(scripts, "budget-guard.mjs") };
}

/**
 * why: Runs the hook once in a fresh git repository, whose common dir holds the exemptions, for a
 * session that is past its one-hour time limit by `overMs`. `exempt` lists the session ids the
 * exemption file names; `agent` makes the call a sub-agent's, with 2,000 tokens used against an
 * agent limit of 1,000.
 */
async function callPastLimit(opts: {
  exempt: readonly string[];
  overMs: number;
  agent?: boolean;
  tool?: string;
  command?: string;
  mainLines?: readonly string[];
  cwd?: string;
}) {
  const { dir, script } = repoWithGuard();
  if (opts.exempt.length > 0)
    writeFileSync(
      join(dir, ".git", "claude-budget-exempt.json"),
      JSON.stringify(
        Object.fromEntries(opts.exempt.map((id) => [id, { grantedAt: "2026-12-15T09:00:00Z" }])),
      ),
    );
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, (opts.mainLines ?? []).map((l) => l + "\n").join(""));
  mkdirSync(join(dir, "session", "subagents"), { recursive: true });
  writeFileSync(
    join(dir, "session", "subagents", "agent-a1.jsonl"),
    JSON.stringify({ message: { id: "m1", usage: { input_tokens: 2_000 } } }) + "\n",
  );
  writeFileSync(
    join(dir, "claude-budget-s1.json"),
    JSON.stringify({ activeMs: HOUR + opts.overMs, lastSeen: Date.now(), files: {} }),
  );
  const cwd = opts.cwd ?? dir;
  const child = spawn(BASH, ["-c", '"$0" "$1"; exit $?', process.execPath, script], {
    cwd,
    detached: true,
    env: {
      ...process.env,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CLAUDE_BUDGET_TOKENS: "0",
      CLAUDE_BUDGET_HOURS: "1",
      CLAUDE_BUDGET_AGENT_TOKENS: "1000",
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(
    JSON.stringify({
      transcript_path: transcript,
      session_id: "s1",
      cwd,
      tool_name: opts.tool ?? "Read",
      ...(opts.agent === true ? { agent_id: "a1" } : {}),
      ...(opts.command === undefined ? {} : { tool_input: { command: opts.command } }),
    }),
  );
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stderr };
}

describe("budget-guard session exemption", () => {
  it("lets an exempt session's main transcript run past the soft and the hard time limit", async () => {
    expect(await callPastLimit({ exempt: ["s1"], overMs: 1_000 })).toEqual({
      status: 0,
      stderr: "",
    });
    expect((await callPastLimit({ exempt: ["s1"], overMs: 2 * HOUR })).status).toBe(0);
  });

  it("finds the grant from the guard's own clone when the tool call runs outside it", async () => {
    const outside = mkdtempSync(join(tmpdir(), "budget-guard-outside-"));
    const result = await callPastLimit({ exempt: ["s1"], overMs: 2 * HOUR, cwd: outside });
    expect(result).toEqual({ status: 0, stderr: "" });
  });

  it("still blocks a session the file does not name, without mentioning the exemption", async () => {
    const result = await callPastLimit({ exempt: ["other"], overMs: 1_000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Budget limit reached: this session");
    expect(result.stderr).not.toMatch(/exempt/i);
  });

  it("keeps a sub-agent of an exempt session to its own agent limit", async () => {
    const result = await callPastLimit({ exempt: ["s1"], overMs: 2 * HOUR, agent: true });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("this agent used");
  });

  it("keeps the stall check in an exempt session", async () => {
    const stalled = await callPastLimit({
      exempt: ["s1"],
      overMs: 1_000,
      tool: "Bash",
      command: "pwd",
      mainLines: [turn("m1", "pwd"), result("m1", "/w"), turn("m2", "pwd"), result("m2", "/w")],
    });
    expect(stalled.status).toBe(2);
    expect(stalled.stderr).toContain("Stall");
  });
});

function cli(guard: { dir: string; script: string }, args: readonly string[], tty = false) {
  const { script } = guard;
  // why: run from a directory outside the guard's repository, so a grant that lands in its .git
  // proves the commands find the file from the script, not from the working directory.
  const outside = mkdtempSync(join(tmpdir(), "budget-guard-outside-"));
  // why: `script` gives the command a terminal, which --exempt requires; BSD and util-linux
  // spell it differently.
  const command = !tty
    ? [process.execPath, script, ...args]
    : process.platform === "darwin"
      ? ["script", "-q", "/dev/null", process.execPath, script, ...args]
      : ["script", "-qec", [process.execPath, script, ...args].join(" "), "/dev/null"];
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd: outside,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

describe("budget-guard exemption commands", () => {
  const ID = "1f698e4d-2fa8-428f-b096-f8f827a1d627";

  it("refuses --exempt from a shell with no terminal, such as a plain Bash call of an agent", () => {
    const guard = repoWithGuard();
    const { dir } = guard;
    const result = cli(guard, ["--exempt", ID]);
    expect(result.status).toBe(2);
    expect(result.out).toContain("own terminal");
    expect(existsSync(join(dir, ".git", "claude-budget-exempt.json"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "grants from a terminal, lists the grant with its time, and removes it",
    () => {
      const guard = repoWithGuard();
      expect(cli(guard, ["--exempt", "not-a-uuid"], true).out).toContain("usage:");
      expect(cli(guard, ["--exempt", ID], true).status).toBe(0);
      expect(readFileSync(join(guard.dir, ".git", "claude-budget-exempt.json"), "utf8")).toContain(
        ID,
      );
      const listed = cli(guard, ["--exemptions"]);
      expect(listed.out).toMatch(new RegExp(`${ID}\\s+granted \\d{4}-\\d\\d-\\d\\dT`));
      expect(cli(guard, ["--unexempt", ID]).status).toBe(0);
      expect(cli(guard, ["--exemptions"]).out).not.toContain(ID);
    },
  );
});
