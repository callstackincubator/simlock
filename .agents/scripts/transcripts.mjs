// Claude Code's transcripts, for the scripts that measure agent runs: review-metrics.mjs,
// instruction-reads.mjs and delivery-counters.mjs. A run is a transcript whose first user
// message starts with the ledger tag line (`toolchain.md`, "Review measurement").
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const projectsRoot = () =>
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");

export function transcripts(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...transcripts(path));
    else if (entry.name.endsWith(".jsonl")) files.push(path);
  }
  return files;
}

// why: transcripts run to hundreds of megabytes; the tag is in the first user record, near the top.
export function firstPrompt(file) {
  const fd = openSync(file, "r");
  const head = Buffer.alloc(256 * 1024);
  const read = readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  for (const line of head.subarray(0, read).toString("utf8").split("\n")) {
    const rec = parsed(line);
    if (rec?.type !== "user") continue;
    return promptOf(rec);
  }
  return "";
}

export function tagOf(file) {
  const first = firstPrompt(file).split("\n")[0].trim();
  if (!first.startsWith("ledger:")) return null;
  const tag = { pr: "-", issue: "-", stage: "-", round: "-", role: "-", lens: "-" };
  for (const [, key, value] of first.matchAll(/(\w+)=(\S+)/g))
    if (key in tag) tag[key] = value.replace(/^#/, "");
  return tag;
}

export function taggedRuns(root = projectsRoot()) {
  return transcripts(root)
    .map((file) => ({ file, tag: tagOf(file) }))
    .filter(({ tag }) => tag !== null);
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SLASH_COMMAND = /<command-name>\/?([\w:-]+)<\/command-name>/g;

// why: a run loads a skill in three ways: the Skill tool, a `/name` a person typed, and an agent
// definition's `skills:` list, which the harness writes as the same command record. Other slash
// commands share that record, so `skills` holds their names too and the caller keeps the skills.
export function runOf(file) {
  const records = readFileSync(file, "utf8").split("\n").map(parsed).filter(Boolean);
  const first = records.find((r) => r.type === "user");
  const blocks = assistantBlocks(records);
  const calls = blocks.filter((b) => b.type === "tool_use");
  return {
    cwd: records.map((r) => r.cwd).find((c) => typeof c === "string") ?? null,
    edited: calls
      .filter((b) => EDIT_TOOLS.has(b.name))
      .map((b) => b.input?.file_path ?? b.input?.notebook_path)
      .filter((p) => typeof p === "string"),
    skills: [
      ...calls.filter((b) => b.name === "Skill").map((b) => String(b.input?.skill ?? "")),
      ...records
        .filter((r) => r.type === "user")
        .flatMap((r) => userTexts(r))
        .flatMap((text) => [...text.matchAll(SLASH_COMMAND)].map((m) => m[1])),
    ],
    prompt: first ? promptOf(first) : "",
    toolInputs: blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => JSON.stringify(b.input ?? {})),
    lastText: blocks.filter((b) => b.type === "text" && b.text?.trim()).at(-1)?.text ?? "",
    startedAt: records.map((r) => r.timestamp).find((t) => typeof t === "string") ?? null,
  };
}

// why: one API message is written as several records with the same id, and since November 2026
// each record holds one block of it, so a message's first record is not the whole message.
function assistantBlocks(records) {
  return records.filter((r) => r.type === "assistant").flatMap((r) => r.message?.content ?? []);
}

// why: a tool result that quotes a command record is a `tool_result` block, which is not read.
function userTexts(rec) {
  const content = rec.message?.content;
  if (typeof content === "string") return [content];
  return Array.isArray(content)
    ? content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text)
    : [];
}

export function promptOf(rec) {
  const content = rec.message?.content;
  if (typeof content === "string") return asSent(content);
  if (!Array.isArray(content)) return "";
  return asSent(content.find((b) => b.type === "text")?.text ?? "");
}

// why: T3 puts a line that names the sending thread above the text one agent sends another, and an
// assignment is told by its own first line.
export const asSent = (text) => text.replace(/^\[T3 Code: [^\n]*\]\n+/, "");

export function parsed(line) {
  if (line === "") return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
