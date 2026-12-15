#!/usr/bin/env node
// Antigravity hook dispatcher: the one command `.agents/hooks.json` runs, so an Antigravity
// session in this repository (the `agy` CLI, the IDE, a T3 Code thread) meets the same guards a
// Claude Code session does. Antigravity names its events as Claude Code does and nothing else:
// the input is `conversationId`, `rootConversationId`, `cwd`, `hookEventName` and
// `toolCall: { name, args }`, and the answer is one JSON object. So each event is put in Claude
// Code's shape, handed to the scripts `.claude/settings.json` wires for it with
// `SIMLOCK_HARNESS=antigravity` set, and their answers are put back in Antigravity's:
//
//   SessionStart               checkout-age.mjs, notes.mjs  their text is one injected message;
//                                                           a sub-agent's start gets none
//   PreToolUse   run_command   tool-guard.mjs               as Bash, `CommandLine` its command
//   PreToolUse   write_file,   edit-hook.mjs                as Write and Edit of `Path`: refuses
//                edit_file                                  an edit in a shared main checkout;
//                                                           sends the rules of the path
//   PostToolUse  run_command   clock.mjs, manual-hook.mjs
//   PostToolUse  read_file, write_file, edit_file
//                              manual-hook.mjs              the module manuals of `Path`
//   PreInvocation              no script                    hands over the text kept since the
//                                                           model's last call
//
//   refusal   a script's exit 2 becomes `{"decision":"deny","reason":<its stderr>}`. Antigravity
//             lets a call through when its hook fails, so this file exits 0 whatever happens.
//   rewrite   a script's `updatedInput.command` becomes `{"overwrite":{"CommandLine":...}}` with
//             no `decision`, so the call still meets the session's own permission checks.
//   text      Antigravity takes text for the model only at a session's start and before a model
//             call. A script's `additionalContext` is kept in
//             $TMPDIR/simlock-agy-context-<conversation> and injected before the next call, one
//             message per text, each once.
//   gh        nothing here puts `.agents/shims` on PATH for a session (session-env.sh needs
//             Claude Code's environment file), so a command that names `gh` or a script under
//             `.agents/scripts/` gets `export PATH='<shims>':"$PATH"` as its first line, after
//             the tool guard has read the command as the agent wrote it.
//
// A sub-agent is a conversation whose `rootConversationId` is another's. It gets Claude Code's
// `agent_id` (its conversation) and `agent_type`: the `typeName` in the record Antigravity keeps
// of it, `<conversations>/<parent>/.system_generated/subagents/<conversation>.json`, where
// `<conversations>` is the folder above `artifactDirectoryPath`; `agent` when no record names it.
//
// A script that fails for any reason but a refusal is reported on stderr and skipped, and input
// this cannot read is answered `{}`: a bug here must never stop an agent.
//
// Measured on Antigravity CLI 1.5.31: the hooks of a worktree's own `.agents/hooks.json` run, in
// `agy -p` and in a T3 Code thread too, with no trust step; a deny's reason reaches the agent; an
// `overwrite` is applied and the tool's result says so; injected messages reach the model, a
// sub-agent's too; SessionStart fires for a sub-agent. What does not run on Antigravity:
// docs/internal/agent-rules/toolchain.md, "Antigravity".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  SessionStart: ["checkout-age.mjs", "notes.mjs"],
  PreToolUse: {
    run_command: ["tool-guard.mjs"],
    write_file: ["edit-hook.mjs"],
    edit_file: ["edit-hook.mjs"],
  },
  PostToolUse: {
    run_command: ["clock.mjs", "manual-hook.mjs"],
    read_file: ["manual-hook.mjs"],
    write_file: ["manual-hook.mjs"],
    edit_file: ["manual-hook.mjs"],
  },
  // why: no script runs before a model call; the text the others left is handed over.
  PreInvocation: [],
};
const CLAUDE_TOOL = { run_command: "Bash", write_file: "Write", edit_file: "Edit" };
const NAMES_GH = /\bgh\b|\.agents\/scripts\//;

function answer(out) {
  console.log(JSON.stringify(out));
  process.exit(0);
}

function message(text) {
  return { systemMessage: { systemMessage: text } };
}

let input;
try {
  input = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  answer({});
}
const safe = (value) => String(value ?? "").replace(/[^\w.-]/g, "_");
const event = input.hookEventName;
const id = safe(input.conversationId);
const root = safe(input.rootConversationId ?? input.conversationId);
const sub = id !== root;
const name = input.toolCall?.name ?? "";
const args = input.toolCall?.args ?? {};
const pending = path.join(os.tmpdir(), `simlock-agy-context-${id}`);

// why: a sub-agent's type is in no hook input; Antigravity writes it where it starts the agent.
// A sub-agent of a sub-agent may be recorded under either, so every conversation is looked in.
function agentType() {
  const conversations = path.dirname(String(input.artifactDirectoryPath ?? ""));
  const record = (parent) =>
    path.join(conversations, parent, ".system_generated", "subagents", `${id}.json`);
  let parents = [];
  try {
    parents = fs.existsSync(record(root)) ? [root] : fs.readdirSync(conversations);
  } catch {}
  for (const parent of parents) {
    try {
      const type = JSON.parse(fs.readFileSync(record(parent), "utf8")).subagentDescriptor?.typeName;
      if (typeof type === "string" && type !== "") return type;
    } catch {}
  }
  return "agent";
}

function toolInput() {
  if (name === "run_command") return { command: args.CommandLine };
  return { file_path: args.Path, path: args.Path };
}

// why: a rename takes the file from a hook of the same conversation that is still adding to it.
function kept() {
  const mine = `${pending}.${process.pid}`;
  try {
    fs.renameSync(pending, mine);
  } catch {
    return [];
  }
  const lines = fs.readFileSync(mine, "utf8").split("\n").filter(Boolean);
  fs.rmSync(mine, { force: true });
  return [...new Set(lines)].map((line) => JSON.parse(line));
}

if (event === "PreInvocation") {
  const texts = kept();
  answer(texts.length > 0 ? { injectSteps: texts.map(message) } : {});
}

const scripts = (event === "SessionStart" ? !sub && SCRIPTS[event] : SCRIPTS[event]?.[name]) || [];
const given = typeof (name === "run_command" ? args.CommandLine : args.Path) === "string";
if (scripts.length === 0 || (event !== "SessionStart" && !given)) answer({});

const call = {
  session_id: root,
  cwd: input.cwd,
  hook_event_name: event,
  ...(sub && { agent_id: id, agent_type: agentType() }),
  ...(event !== "SessionStart" && {
    tool_name: CLAUDE_TOOL[name] ?? "Read",
    tool_input: toolInput(),
  }),
  ...(event === "PostToolUse" && { tool_response: input.result ?? "" }),
};
let command = args.CommandLine;
const texts = [];
for (const script of scripts) {
  const child = spawnSync(process.execPath, [path.join(HERE, script)], {
    input: JSON.stringify(call),
    encoding: "utf8",
    env: { ...process.env, SIMLOCK_HARNESS: "antigravity" },
  });
  if (child.status === 2) {
    answer({ decision: "deny", reason: child.stderr.trim() || `Refused by ${script}.` });
  }
  if (child.status !== 0) {
    process.stderr.write(`agy-hook: ${script} failed (${child.status}): ${child.stderr}`);
    continue;
  }
  const out = child.stdout.trim();
  if (out === "") continue;
  if (event === "SessionStart") {
    texts.push(out);
    continue;
  }
  try {
    const said = JSON.parse(out).hookSpecificOutput ?? {};
    if (typeof said.updatedInput?.command === "string") command = said.updatedInput.command;
    if (typeof said.additionalContext === "string" && said.additionalContext !== "") {
      texts.push(said.additionalContext);
    }
  } catch {
    process.stderr.write(`agy-hook: ${script} printed something that is not JSON\n`);
  }
}

if (event === "SessionStart") {
  answer(texts.length > 0 ? { injectSteps: [message(texts.join("\n\n"))] } : {});
}
if (texts.length > 0) {
  fs.appendFileSync(pending, texts.map((text) => `${JSON.stringify(text)}\n`).join(""));
}
if (event === "PreToolUse" && name === "run_command") {
  if (NAMES_GH.test(command)) {
    const shims = path.resolve(HERE, "..", "shims").replace(/'/g, "'\\''");
    command = `export PATH='${shims}':"$PATH"\n${command}`;
  }
  if (command !== args.CommandLine) answer({ overwrite: { CommandLine: command } });
}
answer({});
