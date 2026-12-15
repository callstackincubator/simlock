#!/usr/bin/env node
// PreToolUse hook (Edit, Write, MultiEdit, NotebookEdit): hands an agent what belongs to the file
// it is about to change, once per agent. A skill's description and a "read this first" line in
// AGENTS.md both leave the read to the agent; the path of an edit is a fact.
//
//   main checkout    refused, for every agent: an edit of a file git tracks in the main checkout
//                    of a clone that worktrees share (main-checkout.mjs says why, and how the
//                    maintainer turns it off). Exit 2, the reason on stderr.
//   always in scope  with the first edit of a file in a checkout, the text of
//                    `docs/internal/agent-rules/always-in-scope.md`, read from that checkout
//   skills           one line per skill that holds the steps for the path (`skillsFor` in
//                    skill-paths.mjs), the first time the agent edits such a path
//   notes            the text of each note under `.agents/memory/` of that checkout whose `paths`
//                    match the file (`notesFor` in notes.mjs)
//
// A file in no checkout (a scratchpad, a temporary directory) sends nothing: the checkout is the
// nearest folder above the file that holds the always-in-scope rule file. The agents that change
// no file of the product get nothing either (`NO_SEND_AGENTS`). An agent whose definition holds
// the short form of the rules gets the skill lines and not the rules (`RULES_IN_DEFINITION`): no
// implementer run opened the file in the five weeks before this hook, by design. The line names
// the skill's file too, for an agent that has no Skill tool.
//
// Claude Code moves a hook's text over 10,000 characters to a file and shows only a preview, so
// one call's text stays under LIMIT: a note that does not fit comes with the agent's next edit of
// a matching file.
//
// State lives in $TMPDIR/claude-edits-<session>[-<agent>].json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isTracked, refusal, sharedMainCheckout } from "./main-checkout.mjs";
import { notesFor } from "./notes.mjs";
import { skillsFor } from "./skill-paths.mjs";

const LIMIT = 9_500;
const RULES = "docs/internal/agent-rules/always-in-scope.md";
const NO_SEND_AGENTS = new Set([
  "reviewer",
  "code-reviewer",
  "claims-reviewer",
  "spec-reviewer",
  "spec-checker",
  "spec-explorer",
  "hardware-verifier",
]);

const RULES_IN_DEFINITION = new Set(["implementer", "bug-triager"]);

const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
const named = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
if (typeof named !== "string" || named === "") process.exit(0);
const file = path.resolve(typeof input.cwd === "string" ? input.cwd : process.cwd(), named);

const shared = sharedMainCheckout(path.dirname(file));
if (shared !== null && isTracked(shared.root, file)) {
  process.stderr.write(`${refusal("this edit is of a tracked file", shared)}\n`);
  process.exit(2);
}
if (!input.session_id || NO_SEND_AGENTS.has(input.agent_type)) process.exit(0);

let root = path.dirname(file);
while (!fs.existsSync(path.join(root, RULES))) {
  const up = path.dirname(root);
  if (up === root) process.exit(0);
  root = up;
}
const relative = path.relative(root, file).split(path.sep).join("/");

const key = [input.session_id, input.agent_id]
  .filter(Boolean)
  .join("-")
  .replace(/[^\w-]/g, "_");
const stateFile = path.join(os.tmpdir(), `claude-edits-${key}.json`);
let state = { rules: false, skills: [], notes: [] };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) };
} catch {}

const pieces = [];
for (const { skill, what } of skillsFor(relative)) {
  if (state.skills.includes(skill)) continue;
  state.skills.push(skill);
  pieces.push(
    `${relative} is ${what}. The steps for it are the \`${skill}\` skill. If it is not in your ` +
      `context, load it with the Skill tool or read .claude/skills/${skill}/SKILL.md.`,
  );
}
if (!state.rules && !RULES_IN_DEFINITION.has(input.agent_type)) {
  state.rules = true;
  pieces.push(
    `${RULES}, what any change includes without being asked:\n\n` +
      fs.readFileSync(path.join(root, RULES), "utf8"),
  );
}
let used = pieces.join("\n\n").length;
for (const note of notesFor(root, relative)) {
  if (state.notes.includes(note.slug)) continue;
  const piece =
    `Note ${note.file} (${note.fields.date}), which an earlier session left for this path:\n\n` +
    note.body.trim();
  if (used + piece.length > LIMIT) continue;
  used += piece.length;
  state.notes.push(note.slug);
  pieces.push(piece);
}
if (pieces.length === 0) process.exit(0);
fs.writeFileSync(stateFile, JSON.stringify(state));

console.log(
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: pieces.join("\n\n") },
  }),
);
