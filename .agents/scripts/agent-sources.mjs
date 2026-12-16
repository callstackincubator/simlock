// The agents of `.claude/agents/` as the scripts that write another harness's form of them read
// them (codex-agents.mjs, agy-agents.mjs), and the writing itself: `sync` writes each file, or
// with `check` writes nothing and exits 1 naming every file that is stale or has no source.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCES = path.join(ROOT, ".claude", "agents");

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

export function agentSources() {
  return fs
    .readdirSync(SOURCES)
    .filter((entry) => entry.endsWith(".md"))
    .sort()
    .map((source) => {
      const text = fs.readFileSync(path.join(SOURCES, source), "utf8");
      const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
      if (match === null) throw new Error(`${source}: no frontmatter`);
      const { fields, lists } = frontmatter(match[1]);
      return {
        source,
        name: fields.name ?? path.basename(source, ".md"),
        fields,
        skills: lists.skills ?? [],
        body: match[2].trim(),
      };
    });
}

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// why: `files` maps each file's name in `dir` to its text; a file there with the same ending and
// no source is an agent that was removed or renamed.
export function sync({ dir, extension, files, harness, script, check }) {
  const held = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(extension)) : [];
  const orphans = held.filter((file) => !files.has(file));
  if (check) {
    const stale = [...files].filter(([file, text]) => read(path.join(dir, file)) !== text);
    if (stale.length + orphans.length > 0) {
      console.error(`Stale ${harness} agents; run \`node .agents/scripts/${script}\`:`);
      for (const file of [...stale.map(([file]) => file), ...orphans].sort()) {
        console.error(`  ${path.relative(ROOT, path.join(dir, file))}`);
      }
      process.exit(1);
    }
    console.log(`${harness} agents are current.`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of files) fs.writeFileSync(path.join(dir, file), text);
  for (const file of orphans) fs.rmSync(path.join(dir, file));
  console.log(`Wrote ${files.size} agents under ${path.relative(ROOT, dir)}.`);
}
