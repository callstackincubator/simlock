#!/usr/bin/env node
// `node .agents/scripts/codex-agents.mjs [--check]`: writes .codex/agents/<name>.toml, one Codex
// custom agent per .claude/agents/<name>.md, with the same name, description and effort, and
// the same instructions under a short preamble that says what differs on Codex. It names no
// model: a Codex agent runs on the model of the session that starts it. Codex reads
// .codex/agents/ from the checkout it runs in, so the files are committed: run this after a
// change to an agent file. --check writes nothing and exits 1 naming every file that is stale or
// has no source; codex-agents.test.ts runs it, so a stale file fails the push.
//
// What a Codex agent does not get, measured on Codex 0.177.1: the `tools` list (every Codex
// agent has every tool), and the text the tool guard adds to a Claude Code agent's prompt
// (Codex shows a hook the prompt encrypted, and takes no changed call from it). Each agent
// file already says which file to open when its prompt does not carry that text.
import path from "node:path";
import { agentSources, ROOT, sync } from "./agent-sources.mjs";

const PREAMBLE = [
  "You run on Codex. The text below is written for Claude Code; read it with these changes.",
  "",
  '- Its `Agent` tool is `spawn_agent`: name the agent in `agent_type`, pass `fork_turns: "none"`',
  "  and put all the agent needs in `message`. `run_in_background` has no counterpart: wait for",
  "  each agent you start with `wait_agent`.",
  "- No hook adds text to your prompt. Where the text says your prompt carries a brief, a",
  "  protocol or a part of a rule file, open the file it names.",
];

// why: Claude Code loads a `skills:` entry into the agent with its instructions; Codex does not.
const skillLine = (skill) =>
  `- Read \`.agents/skills/${skill}/SKILL.md\` before you start: on Claude Code it comes with this text.`;

function agentToml({ source, name, fields, skills, body }) {
  if (body.includes("'''")) throw new Error(`${source}: the body holds ''' and cannot be quoted`);
  const lines = [
    `# Generated from .claude/agents/${source} by .agents/scripts/codex-agents.mjs. Edit that file, then run the script.`,
    `name = ${JSON.stringify(name)}`,
    `description = ${JSON.stringify(fields.description ?? "")}`,
  ];
  if (fields.effort) lines.push(`model_reasoning_effort = ${JSON.stringify(fields.effort)}`);
  lines.push(
    "developer_instructions = '''",
    ...PREAMBLE,
    ...skills.map(skillLine),
    "",
    body,
    "'''",
    "",
  );
  return lines.join("\n");
}

sync({
  dir: path.join(ROOT, ".codex", "agents"),
  extension: ".toml",
  files: new Map(agentSources().map((agent) => [`${agent.name}.toml`, agentToml(agent)])),
  harness: "Codex",
  script: "codex-agents.mjs",
  check: process.argv.includes("--check"),
});
