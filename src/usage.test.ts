import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "usage.mjs",
);

const message = (id: string, model: string, usage: Record<string, number>) =>
  JSON.stringify({ type: "assistant", message: { id, model, usage, content: [] } });

function session(): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-"));
  const main = join(dir, "s1.jsonl");
  writeFileSync(
    main,
    [
      message("m1", "model-a", {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 100_000,
      }),
      "",
    ].join("\n"),
  );
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  writeFileSync(
    join(dir, "s1", "subagents", "agent-a1.jsonl"),
    [
      message("m2", "model-b", { input_tokens: 400_000 }),
      message("m2", "model-b", { input_tokens: 400_000 }),
      JSON.stringify({ type: "user", message: { content: "not an api message" } }),
      "not json at all",
      "",
    ].join("\n"),
  );
  return main;
}

// why: a Codex session as its rollouts record it: the session's own file, a sub-agent's file
// whose first record names the session, and another session's file in the same day's folder.
function codexSession() {
  const dir = mkdtempSync(join(tmpdir(), "usage-codex-"));
  const rollout = (id: string, session: string, ...responses: object[]) => {
    const file = join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    const records = [
      { type: "session_meta", payload: { session_id: session, id } },
      ...responses.map((payload) => ({ type: "token_usage_record", payload })),
    ];
    writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return file;
  };
  const main = rollout("s1", "s1", {
    response_id: "r1",
    model: "gpt-x",
    usage: { input_tokens: 1_000_000, cached_input_tokens: 600_000, output_tokens: 20_000 },
  });
  const response = { response_id: "r2", model: "gpt-y", usage: { input_tokens: 300_000 } };
  const agent = rollout("c1", "s1", response, response);
  rollout("s2", "s2", { response_id: "r3", model: "gpt-x", usage: { input_tokens: 5_000_000 } });
  return { main, agent };
}

// why: an Antigravity session as it is logged: a folder per conversation, the session's holding
// a record of the sub-agent it started and that one's a record of its own, and another
// session's folder beside them.
function antigravitySession() {
  const conversations = mkdtempSync(join(tmpdir(), "usage-agy-"));
  const log = (id: string, children: readonly string[], ...steps: object[]) => {
    const dir = join(conversations, id, ".system_generated");
    mkdirSync(join(dir, "logs"), { recursive: true });
    mkdirSync(join(dir, "subagents"));
    for (const child of children) {
      writeFileSync(
        join(dir, "subagents", `${child}.json`),
        JSON.stringify({ conversationId: child }),
      );
    }
    const file = join(dir, "logs", "transcript_full.jsonl");
    writeFileSync(
      file,
      steps.map((s, at) => JSON.stringify({ step_index: at, ...s })).join("\n") + "\n",
    );
    return file;
  };
  const call = (model: string, tokens: Record<string, number>) => ({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    model,
    ...tokens,
  });
  const main = log(
    "s1",
    ["c1"],
    { type: "USER_INPUT", content: "hi" },
    call("gem-a", {
      input_tokens: 1_000_000,
      cache_read_tokens: 1_000_000,
      output_tokens: 100_000,
    }),
  );
  const agent = log("c1", ["g1"], call("gem-b", { input_tokens: 400_000, output_tokens: 0 }), {
    type: "GENERIC",
    source: "MODEL",
    content: "a result",
  });
  log("g1", [], call("gem-b", { input_tokens: 100_000, output_tokens: 0 }));
  log("s2", [], call("gem-a", { input_tokens: 5_000_000, output_tokens: 0 }));
  return { main, agent };
}

function run(args: readonly string[], env: Record<string, string> = {}) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, CLAUDE_TRANSCRIPT_PATH: "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, stdout: failed.stdout };
  }
}

describe("usage.mjs", () => {
  it("counts the final OpenCode message once and distinguishes missing usage from zero", () => {
    const file = join(mkdtempSync(join(tmpdir(), "opencode-")), "messages.json");
    const message = {
      type: "assistant",
      id: "a",
      model: { id: "gpt-6.2-sol" },
      tokens: {
        input: 500000,
        output: 50000,
        reasoning: 30000,
        cache: { read: 1000000, write: 0 },
      },
    };
    writeFileSync(file, JSON.stringify([message, message]));
    expect(run([file]).stdout).toContain("tokens=1.0M turns=1");
    writeFileSync(file, JSON.stringify([{ type: "user", text: "hello" }]));
    expect(run([file]).stdout).toContain("tokens=unknown");
  });
  it("weights input, cache reads and output, counts a message written on two lines once, and sums per model", () => {
    const result = run([session()]);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("tokens=2.0M turns=2 agents=1\n  model-a 1.6M\n  model-b 0.4M\n");
  });

  it("reads a Codex session from its rollouts: cached input counts as a cache read, a response once, and only the sub-agents whose first record names the session, from any of its files", () => {
    const { main, agent } = codexSession();
    const expected = "tokens=0.9M turns=2 agents=1\n  gpt-x 0.6M\n  gpt-y 0.3M\n";

    expect(run([main]).stdout).toBe(expected);
    expect(run([agent]).stdout).toBe(expected);
  });

  it("reads an Antigravity session from the logs of its conversations: a model call's input, cache read and output, the sub-agents its records name and theirs, and no other session, from any of its files", () => {
    const { main, agent } = antigravitySession();
    const expected = "tokens=2.1M turns=3 agents=2\n  gem-a 1.6M\n  gem-b 0.5M\n";

    expect(run([main]).stdout).toBe(expected);
    expect(run([agent]).stdout).toBe(expected);
  });

  it("reads the transcript from CLAUDE_TRANSCRIPT_PATH when none is given, and fails without either", () => {
    const main = session();

    expect(run([], { CLAUDE_TRANSCRIPT_PATH: main }).stdout).toContain("tokens=2.0M");
    expect(run([]).status).toBe(64);
  });
});
