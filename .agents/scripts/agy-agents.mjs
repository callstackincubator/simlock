#!/usr/bin/env node
// `node .agents/scripts/agy-agents.mjs [--check]`: writes .agents/agents/<name>.md, one
// Antigravity custom agent per .claude/agents/<name>.md, with the same name and description,
// Antigravity's names for the tools the source lists, and the same instructions under a short
// preamble that says what differs on Antigravity. It names no model: an Antigravity agent runs
// on the model of the session that starts it. Antigravity reads .agents/agents/ from the
// checkout it runs in, so the files are committed: run this after a change to an agent file.
// --check writes nothing and exits 1 naming every file that is stale or has no source;
// agy-agents.test.ts runs it, so a stale file fails the push.
//
// The tools: an Antigravity agent whose file lists none gets a small read-only set, and a name
// Antigravity does not know may hang the agent, so `TOOLS` holds only names its main agent
// lists. `Grep`, `Glob`, `Skill` and `WebFetch` have no tool there: an agent with
// `run_command` searches and fetches through it and opens a skill's file, and the
// `spec-reviewer`, which runs nothing, reads the files its prompt and its briefs name.
// `send_message` is how an agent reports, so every agent has it. An agent may be started as a
// sub-agent only (`mainAgent: false`).
//
// What an Antigravity agent does get, unlike a Codex one: the text the tool guard adds to its
// prompt (agy-hook.mjs). Measured on Antigravity CLI 1.5.31.
import path from "node:path";
import { agentSources, ROOT, sync } from "./agent-sources.mjs";

const TOOLS = {
  Bash: ["run_command"],
  Read: ["read_file"],
  Edit: ["edit_file"],
  Write: ["write_file"],
  Agent: ["invoke_subagent", "manage_subagents"],
  WebSearch: ["search_web"],
  TaskStop: ["manage_task"],
};

const PREAMBLE = [
  "You run on Antigravity. The text below is written for Claude Code; read it with these changes.",
  "",
  "- Its tools have other names here: `Bash` is `run_command`, `Read` is `read_file`, `Edit` and",
  "  `Write` are `edit_file` and `write_file`. `Grep` and `Glob` have no counterpart: search with",
  "  `rg` through `run_command` when you have it. Loading a skill is reading its `SKILL.md`.",
  "- Its `Agent` tool is `invoke_subagent`: name the agent in `TypeName`, put all it needs in",
  "  `Prompt`, and pass no `Model` and no `Workspace`. The agent runs in the background and its",
  "  report reaches you as a message: end your turn and wait for it. `run_in_background` has no",
  "  counterpart.",
  "- A command takes no `timeout`. One that outlasts its wait goes on in the background, and you",
  "  are told when it ends: end your turn and wait for that, and never poll.",
  "- Your report goes to the agent that started you. Where the text says to end with your report",
  "  block, send that block with `send_message` as the last thing you do, and nothing after it.",
];

// why: Claude Code loads a `skills:` entry into the agent with its instructions; Antigravity
// does not.
const skillLine = (skill) =>
  `- Read \`.agents/skills/${skill}/SKILL.md\` before you start: on Claude Code it comes with this text.`;

function agentFile({ source, name, fields, skills, body }) {
  const listed = (fields.tools ?? "").split(",").flatMap((tool) => TOOLS[tool.trim()] ?? []);
  const tools = [...new Set([...listed, "send_message"])];
  return [
    "---",
    `# Generated from .claude/agents/${source} by .agents/scripts/agy-agents.mjs. Edit that file, then run the script.`,
    `name: ${name}`,
    `description: ${fields.description ?? ""}`,
    "tools:",
    ...tools.map((tool) => `  - ${tool}`),
    "subagent: true",
    "mainAgent: false",
    "---",
    "",
    ...PREAMBLE,
    ...skills.map(skillLine),
    "",
    body,
    "",
  ].join("\n");
}

sync({
  dir: path.join(ROOT, ".agents", "agents"),
  extension: ".md",
  files: new Map(agentSources().map((agent) => [`${agent.name}.md`, agentFile(agent)])),
  harness: "Antigravity",
  script: "agy-agents.mjs",
  check: process.argv.includes("--check"),
});
