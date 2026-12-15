#!/usr/bin/env node
// Codex hook dispatcher: the one command `.codex/hooks.json` runs, so a Codex session in this
// repository meets the same guards a Claude Code session does. Codex sends hook events in
// Claude Code's shape (`session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`), so
// each event runs the scripts `.claude/settings.json` wires for it, on the same stdin:
//
//   SessionStart              checkout-age.mjs, notes.mjs       their text is the session's context
//   PreToolUse   Bash         tool-guard.mjs                    a refusal exits 2, the reason on stderr
//   PreToolUse   apply_patch  edit-hook.mjs, once per file      refuses an edit in a shared main
//                                                               checkout; sends the rules of the path
//   PostToolUse  Bash         clock.mjs, manual-hook.mjs
//   PostToolUse  apply_patch  manual-hook.mjs                   the module manuals of the paths
//
// Codex edits files with `apply_patch`, whose input is the patch text; each file it names
// (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`) is handed to
// edit-hook.mjs as Claude Code's Edit of that file. Every other event and tool exits 0 with no output.
// A script that fails for any reason but a refusal is reported on stderr and skipped: a bug
// here must never stop an agent.
//
// Measured on Codex 0.177.1: in a worktree Codex reads the hooks of the main checkout's
// `.codex/hooks.json`, never the worktree's own. So `.codex/hooks.json` reaches this file
// through `git rev-parse --show-toplevel` and checks that it exists: the scripts that run are
// the worktree's own, a checkout from before this file runs nothing, and a branch cannot add a
// hook before it merges. What does not run on Codex, and the trust a machine gives once:
// docs/internal/agent-rules/toolchain.md, "Codex".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  SessionStart: { "": ["checkout-age.mjs", "notes.mjs"] },
  PreToolUse: { Bash: ["tool-guard.mjs"], apply_patch: ["edit-hook.mjs"] },
  PostToolUse: { Bash: ["clock.mjs", "manual-hook.mjs"], apply_patch: ["manual-hook.mjs"] },
};
// why: edit-hook.mjs reads one `file_path`; manual-hook.mjs finds paths in any text, the patch's too.
const PER_FILE = new Set(["edit-hook.mjs"]);
const PATCHED = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

const raw = fs.readFileSync(0, "utf8") || "{}";
let input = {};
try {
  input = JSON.parse(raw);
} catch {}
const event = input.hook_event_name;
const tool = event === "SessionStart" ? "" : input.tool_name;
const scripts = SCRIPTS[event]?.[tool] ?? [];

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
