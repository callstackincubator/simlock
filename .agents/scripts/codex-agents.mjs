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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCES = path.join(ROOT, ".claude", "agents");
const TWINS = path.join(ROOT, ".codex", "agents");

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

function frontmatter(block) {
  const fields = {};
  const lists = {};
  let key = null;
  for (const line of block.split("\n")) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    const item = /^\s+-\s+(.+)$/.exec(line);
    if (field !== null) {
      key = field[1];
      fields[key] = field[2].trim();
    } else if (item !== null && key !== null) {
      (lists[key] ??= []).push(item[1].trim());
    }
  }
  return { fields, lists };
}

function agentToml(file) {
  const source = path.basename(file);
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(fs.readFileSync(file, "utf8"));
  if (match === null) throw new Error(`${source}: no frontmatter`);
  const { fields, lists } = frontmatter(match[1]);
  const name = fields.name ?? path.basename(file, ".md");
  const body = match[2].trim();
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
    ...(lists.skills ?? []).map(skillLine),
    "",
    body,
    "'''",
    "",
  );
  return { name, toml: lines.join("\n") };
}

function agentFiles() {
  const files = new Map();
  for (const entry of fs.readdirSync(SOURCES).sort()) {
    if (!entry.endsWith(".md")) continue;
    const { name, toml } = agentToml(path.join(SOURCES, entry));
    files.set(path.join(TWINS, `${name}.toml`), toml);
  }
  return files;
}

function written() {
  return fs.existsSync(TWINS)
    ? fs
        .readdirSync(TWINS)
        .filter((f) => f.endsWith(".toml"))
        .map((f) => path.join(TWINS, f))
    : [];
}

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const files = agentFiles();
const orphans = written().filter((file) => !files.has(file));

if (process.argv.includes("--check")) {
  const stale = [...files].filter(([file, toml]) => read(file) !== toml).map(([file]) => file);
  if (stale.length + orphans.length > 0) {
    console.error("Stale Codex agents; run `node .agents/scripts/codex-agents.mjs`:");
    for (const file of [...stale, ...orphans].sort()) {
      console.error(`  ${path.relative(ROOT, file)}`);
    }
    process.exit(1);
  }
  console.log("Codex agents are current.");
} else {
  fs.mkdirSync(TWINS, { recursive: true });
  for (const [file, toml] of files) fs.writeFileSync(file, toml);
  for (const file of orphans) fs.rmSync(file);
  console.log(`Wrote ${files.size} agents under ${path.relative(ROOT, TWINS)}.`);
}
