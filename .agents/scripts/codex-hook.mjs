#!/usr/bin/env node
// Codex hook dispatcher: the one command `.codex/hooks.json` runs, so a Codex session in this
// repository meets the same guards a Claude Code session does. Codex sends hook events in
// Claude Code's shape (`session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`,
// `agent_id` and `agent_type` inside a sub-agent), so each event runs the scripts
// `.claude/settings.json` wires for it, on the same stdin, with `SIMLOCK_HARNESS=codex` set:
//
//   SessionStart              checkout-age.mjs, notes.mjs       their text is the session's context
//   PreToolUse   Bash         budget-guard.mjs, tool-guard.mjs  a refusal exits 2, the reason on stderr
//   PreToolUse   apply_patch  budget-guard.mjs, then            refuses an edit in a shared main
//                             edit-hook.mjs once per file       checkout; sends the rules of the path
//   PreToolUse   spawn_agent  budget-guard.mjs, and the rule below
//   PostToolUse  T3           t3-capture.mjs                    private catalogs and task replies
//   PostToolUse  Bash         clock.mjs, manual-hook.mjs
//   PostToolUse  apply_patch  manual-hook.mjs                   the module manuals of the paths
//   SubagentStop              report-guard.mjs                  its answer goes to Codex as it is
//   Stop and SubagentStop      meter-stop.mjs                    usage for the bound attempt
//
// Codex edits files with `apply_patch`, whose input is the patch text; each file it names
// (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`) is handed to
// edit-hook.mjs as Claude Code's Edit of that file. Every other event and tool exits 0 with no output.
// A script that fails for any reason but a refusal is reported on stderr and skipped: a bug
// here must never stop an agent.
//
// Starting an agent: Codex gives a new agent its parent's whole conversation unless the call
// says `fork_turns: "none"`. Require it for all workers because role information is encrypted.
// Workers use their own prompt, and a review lens that saw the
// coordinator's conversation would not be blind (delivery rule 14). The agent's prompt reaches
// a hook encrypted, so the tool guard's `prompt` checks have nothing to read here.
//
// A sub-agent's stop: the report guard may send an agent back any number of times, and nothing
// says Codex ends such a run on its own, so after 8 refusals of one agent the next is dropped.
//
// Measured on Codex 0.177.1: a hook's `additionalContext` reaches the agent, a sub-agent too; a
// SubagentStop answer of `decision: block` gives the agent its reason and another turn; an
// `updatedInput` is not applied; the tool that starts an agent is named
// `collaborationspawn_agent`. In a worktree Codex reads the hooks of the main checkout's
// `.codex/hooks.json`, never the worktree's own. So `.codex/hooks.json` reaches this file
// through `git rev-parse --show-toplevel` and checks that it exists: the scripts that run are
// the worktree's own, a checkout from before this file runs nothing, and a branch cannot add a
// hook before it merges. What does not run on Codex, and the trust a machine gives once:
// docs/internal/agent-rules/toolchain.md, "Codex".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionRole } from "./worker-role.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  SessionStart: { "": ["checkout-age.mjs", "notes.mjs"] },
  PreToolUse: {
    Bash: ["budget-guard.mjs", "tool-guard.mjs"],
    apply_patch: ["budget-guard.mjs", "edit-hook.mjs"],
    collaborationspawn_agent: ["budget-guard.mjs"],
  },
  PostToolUse: {
    Bash: ["clock.mjs", "manual-hook.mjs"],
    apply_patch: ["manual-hook.mjs"],
    mcp__t3_code__orchestrator_capabilities: ["t3-capture.mjs"],
    mcp__t3_code__delegate_task: ["t3-capture.mjs"],
    mcp__t3_code__t3_thread_send: ["t3-capture.mjs"],
    mcp__t3_code_direct__delegate_task: ["t3-capture.mjs"],
    mcp__t3_code__task_status: ["t3-capture.mjs"],
  },
  SubagentStop: { "": ["report-guard.mjs", "meter-stop.mjs"] },
  Stop: { "": ["meter-stop.mjs"] },
};
const STOP_REFUSALS = 8;
// why: edit-hook.mjs reads one `file_path`; manual-hook.mjs finds paths in any text, the patch's too.
const PER_FILE = new Set(["edit-hook.mjs"]);
const PATCHED = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

let raw = fs.readFileSync(0, "utf8") || "{}";
let input = {};
try {
  input = JSON.parse(raw);
} catch {}
const event = input.hook_event_name;
const tool = input.tool_name ?? "";
const scripts = SCRIPTS[event]?.[tool] ?? [];
if (input.cwd && fs.existsSync(input.cwd)) process.chdir(input.cwd);
try {
  const identity = sessionRole(input);
  if (identity) {
    input.assignedRole = identity.role;
    input.assignment = identity.assignment;
    raw = JSON.stringify(input);
  }
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

if (event === "PreToolUse" && tool === "collaborationspawn_agent") spawnRule();

function spawnRule() {
  const type = String(input.tool_input?.agent_type ?? "default");
  if (input.tool_input?.fork_turns === "none") return;
  process.stderr.write(
    `Refused: start the \`${type}\` agent with \`fork_turns: "none"\`. It works from its own ` +
      "prompt, and without that Codex hands it your whole conversation. Put all it needs in " +
      "`message`, then start it again.\n",
  );
  process.exit(2);
}

// why: counted per agent in the temp directory, as a hook keeps nothing between two calls.
function mayRefuseStop() {
  const id = String(input.agent_id ?? "agent").replace(/[^\w.-]/g, "_");
  const file = path.join(os.tmpdir(), `simlock-codex-stop-${id}`);
  let count = 0;
  try {
    count = Number(fs.readFileSync(file, "utf8")) || 0;
  } catch {}
  if (count >= STOP_REFUSALS) return false;
  fs.writeFileSync(file, String(count + 1));
  return true;
}

function calls(script) {
  if (tool !== "apply_patch" || !PER_FILE.has(script)) return [raw];
  const patch = String(input.tool_input?.command ?? input.tool_input?.input ?? "");
  const files = [...new Set([...patch.matchAll(PATCHED)].map((m) => m[1].trim()))];
  return files.map((file) =>
    JSON.stringify({ ...input, tool_name: "Edit", tool_input: { file_path: file } }),
  );
}

const contexts = [];
for (const script of scripts) {
  for (const call of calls(script)) {
    const child = spawnSync(process.execPath, [path.join(HERE, script)], {
      input: call,
      encoding: "utf8",
      env: { ...process.env, SIMLOCK_HARNESS: "codex" },
    });
    if (child.status === 2) {
      process.stderr.write(child.stderr);
      process.exit(2);
    }
    if (child.status !== 0) {
      process.stderr.write(`codex-hook: ${script} failed (${child.status}): ${child.stderr}`);
      continue;
    }
    const out = child.stdout.trim();
    if (out === "") continue;
    if (event === "SessionStart") {
      contexts.push(out);
      continue;
    }
    if (event === "SubagentStop") {
      if (mayRefuseStop()) console.log(out);
      continue;
    }
    try {
      const context = JSON.parse(out).hookSpecificOutput?.additionalContext;
      if (typeof context === "string" && context !== "" && !contexts.includes(context)) {
        contexts.push(context);
      }
    } catch {
      process.stderr.write(`codex-hook: ${script} printed something that is not JSON\n`);
    }
  }
}
if (contexts.length > 0 && event === "SessionStart") console.log(contexts.join("\n\n"));
else if (contexts.length > 0) {
  console.log(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: contexts.join("\n\n") },
    }),
  );
}
