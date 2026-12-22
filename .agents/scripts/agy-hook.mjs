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
//   PreToolUse   every tool    budget-guard.mjs             first, with the conversation's log
//                but                                        as its transcript; an agent it
//                send_message                               stops can still report
//   PreToolUse   run_command   tool-guard.mjs               as Bash, `CommandLine` its command,
//                                                           in `Cwd` when the call names one
//   PreToolUse   write_file,   edit-hook.mjs                as Write and Edit of `Path`: refuses
//                edit_file                                  an edit in a shared main checkout;
//                                                           sends the rules of the path
//   PreToolUse   invoke_subagent
//                              tool-guard.mjs               as Agent: `TypeName` its type,
//                                                           `Prompt` its prompt, a `Model` but
//                                                           `inherit` its model, `Workspace:
//                                                           "branch"` its isolation
//   PostToolUse  run_command   clock.mjs, manual-hook.mjs
//   PostToolUse  read_file, write_file, edit_file
//                              manual-hook.mjs              the module manuals of `Path`
//   PreInvocation              no script                    hands over the text kept since the
//                                                           model's last call
//   Stop                       report-guard.mjs             a sub-agent's only, as SubagentStop
//
//   refusal   a script's exit 2 becomes `{"decision":"deny","reason":<its stderr>}`. Antigravity
//             lets a call through when its hook fails, so this file exits 0 whatever happens.
//   rewrite   a script's `updatedInput.command` becomes `{"overwrite":{"CommandLine":...}}`, and
//             its `updatedInput.prompt` `{"overwrite":{"Prompt":...}}`, with no `decision`, so
//             the call still meets the session's own permission checks.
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
// `agent_id` (its conversation) and `agent_type`: the assignment in its first prompt, or
// the `typeName` in the record Antigravity keeps
// of it, `<conversations>/<parent>/.system_generated/subagents/<conversation>.json`, where
// `<conversations>` is the folder above `artifactDirectoryPath`; `agent` when no record names it.
//
// A sub-agent's stop: an Antigravity agent reports by `send_message` to its parent, so the report
// guard is handed the last message the agent sent (agy-transcript.mjs reads it from the
// conversation) and a copy of the conversation in Claude Code's shape, in
// $TMPDIR/simlock-agy-run-<conversation>.jsonl. Its `decision: block` becomes `{"decision":
// "continue"}`, which gives the agent the reason and another turn. A stop while something the
// agent started still runs (`fullyIdle: false`) is let through: Antigravity wakes the agent when
// that ends, and it stops again. Nothing says Antigravity ends a run that is sent back for ever,
// so after 8 refusals of one agent the next is dropped.
//
// A script that fails for any reason but a refusal is reported on stderr and skipped, and input
// this cannot read is answered `{}`: a bug here must never stop an agent.
//
// Measured on Antigravity CLI 1.5.31: the hooks of a worktree's own `.agents/hooks.json` run, in
// `agy -p` and in a T3 Code thread too, with no trust step; a deny's reason reaches the agent; an
// `overwrite` is applied and the tool's result says so; injected messages reach the model, a
// sub-agent's too; SessionStart fires for a sub-agent; a Stop answer of `continue` gives a
// sub-agent its reason and another turn. What does not run on Antigravity:
// docs/internal/agent-rules/toolchain.md, "Antigravity".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentRecord, claudeRecords, sent, steps } from "./agy-transcript.mjs";
import { promptRole } from "./worker-role.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  SessionStart: ["checkout-age.mjs", "notes.mjs"],
  PreToolUse: {
    "*": ["budget-guard.mjs"],
    run_command: ["tool-guard.mjs"],
    write_file: ["edit-hook.mjs"],
    edit_file: ["edit-hook.mjs"],
    invoke_subagent: ["tool-guard.mjs"],
  },
  PostToolUse: {
    run_command: ["clock.mjs", "manual-hook.mjs"],
    read_file: ["manual-hook.mjs"],
    write_file: ["manual-hook.mjs"],
    edit_file: ["manual-hook.mjs"],
  },
  // why: no script runs before a model call; the text the others left is handed over.
  PreInvocation: [],
  Stop: ["report-guard.mjs"],
};
const CLAUDE_TOOL = {
  run_command: "Bash",
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  invoke_subagent: "Agent",
};
const STOP_REFUSALS = 8;
const SEND =
  "On Antigravity your report is the last message you send your parent: send the block with " +
  "`send_message`, and nothing after it.";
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

// why: Antigravity records a generic type for every assignment. Older runs have only a type.
// A sub-agent of a sub-agent may be recorded under either, so every conversation is looked in.
function agentType() {
  const role = promptRole(claudeRecords(steps(input.transcriptPath))[0]?.message?.content);
  if (role) return role;
  const conversations = path.dirname(String(input.artifactDirectoryPath ?? ""));
  const type = agentRecord(conversations, id, root)?.record.subagentDescriptor?.typeName;
  return typeof type === "string" && type !== "" ? type : "agent";
}

function toolInput() {
  if (name === "run_command") return { command: args.CommandLine };
  if (name === "invoke_subagent") {
    return {
      subagent_type: args.TypeName,
      prompt: args.Prompt,
      description: args.Role,
      ...(typeof args.Model === "string" && args.Model !== "inherit" && { model: args.Model }),
      ...(args.Workspace === "branch" && { isolation: "worktree" }),
    };
  }
  return { file_path: args.Path, path: args.Path };
}

// why: counted per agent in the temp directory, as a hook keeps nothing between two calls.
function mayRefuseStop() {
  const file = path.join(os.tmpdir(), `simlock-agy-stop-${id}`);
  let count = 0;
  try {
    count = Number(fs.readFileSync(file, "utf8")) || 0;
  } catch {}
  if (count >= STOP_REFUSALS) return false;
  fs.writeFileSync(file, String(count + 1));
  return true;
}

function stopCall() {
  const all = steps(input.transcriptPath);
  const copy = path.join(os.tmpdir(), `simlock-agy-run-${id}.jsonl`);
  fs.writeFileSync(
    copy,
    claudeRecords(all)
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );
  return {
    hook_event_name: "SubagentStop",
    last_assistant_message: sent(all).at(-1) ?? "",
    agent_transcript_path: copy,
    stop_hook_active: input.continuationActive === true,
  };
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

const ARGUMENT = { run_command: "CommandLine", invoke_subagent: "Prompt" };
const tooled = event === "PreToolUse" || event === "PostToolUse";
// why: a start is the main session's, a stop a sub-agent's that has nothing left running.
const mine = { SessionStart: !sub, Stop: sub && input.fullyIdle !== false };
// why: a script of one tool reads the argument that names what the call is about; a call
// without it has nothing to check.
const given = typeof args[ARGUMENT[name] ?? "Path"] === "string";
// why: `send_message` is how an agent reports, and a guard that stops an agent tells it to
// report; nothing checks that call.
const every = name === "send_message" ? [] : (SCRIPTS[event]?.["*"] ?? []);
const scripts = tooled
  ? [...every, ...((given && SCRIPTS[event][name]) || [])]
  : (mine[event] && SCRIPTS[event]) || [];
if (scripts.length === 0) answer({});

const call = {
  session_id: root,
  cwd: typeof args.Cwd === "string" && args.Cwd !== "" ? args.Cwd : input.cwd,
  hook_event_name: event,
  ...(sub && { agent_id: id, agent_type: agentType() }),
  ...(tooled && { tool_name: CLAUDE_TOOL[name] ?? name, tool_input: toolInput() }),
  ...(event === "PostToolUse" && { tool_response: input.result ?? "" }),
  ...(event === "Stop" && stopCall()),
};
// why: only the budget guard reads the conversation's log; the manual hook would read it for a
// skill in Claude Code's shape.
const logged = { "budget-guard.mjs": { transcript_path: input.transcriptPath } };
let command = args.CommandLine;
let prompt = args.Prompt;
const texts = [];
for (const script of scripts) {
  const child = spawnSync(process.execPath, [path.join(HERE, script)], {
    input: JSON.stringify({ ...call, ...logged[script] }),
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
    if (event === "Stop") {
      fs.rmSync(call.agent_transcript_path, { force: true });
      const { decision, reason } = JSON.parse(out);
      if (decision === "block" && mayRefuseStop()) {
        answer({ decision: "continue", reason: `${reason} ${SEND}` });
      }
      continue;
    }
    const said = JSON.parse(out).hookSpecificOutput ?? {};
    if (typeof said.updatedInput?.command === "string") command = said.updatedInput.command;
    if (typeof said.updatedInput?.prompt === "string") prompt = said.updatedInput.prompt;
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
if (event === "PreToolUse" && prompt !== args.Prompt) answer({ overwrite: { Prompt: prompt } });
answer({});
