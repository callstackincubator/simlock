#!/usr/bin/env node
// `node .agents/scripts/usage.mjs [<transcript.jsonl>]`: what a Claude Code session and its
// sub-agents have used so far, read from their transcripts. The default transcript is
// $CLAUDE_TRANSCRIPT_PATH, which session-env.sh exports at session start.
//
// A Codex session is read the same way from its rollout (`rollout-<time>-<id>.jsonl` under
// ~/.codex/sessions/<year>/<month>/<day>/): pass the file. Each API response is one
// `token_usage_record`, whose input count includes the cached part. A sub-agent's rollout is a
// file of its own whose first record names the session, so the session's files are the rollouts
// in the same folder that name it: an agent started after midnight, in the next day's folder,
// is not counted with its session.
//
// An Antigravity session is read from the logs of its conversations
// (`<conversation>/.system_generated/logs/transcript_full.jsonl`, the path a hook gets): pass
// the log of any conversation in it. agy-transcript.mjs says how the session's conversations
// are found and what a step holds; a turn is a model step, and thinking tokens are not counted.
//
// OpenCode message exports (JSON array, messages envelope or JSONL) count each assistant
// message once. A file without a recognized usage record prints unknown, never zero.
//   tokens=<n>M turns=<n> agents=<n>
//     <model> <n>M
//
// Tokens are "input-token equivalents", weighted roughly by price: input 1, cache write 1.25,
// cache read 0.1, output 5. A turn is one assistant message. budget-guard.mjs imports
// `sessionFiles(path)` (the session's transcript and its sub-agents'), `emptyState()` and
// `scan(file, state)`, which reads what the file gained since `state.offset` into it: tokens,
// turns, the model, and `recent`, the last Bash commands with a hash of what each returned.
// For a rollout `subDir` is null, and `recent` holds the commands of each shell call. For an
// Antigravity log `subDir` is null too, and `recent` holds each `run_command` call's command.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { conversationLogs } from "./agy-transcript.mjs";

const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const RECENT = 6;
const PENDING = 50;

export function weighted(u) {
  return (
    (u.input_tokens ?? 0) * WEIGHTS.input +
    (u.cache_creation_input_tokens ?? 0) * WEIGHTS.cacheWrite +
    (u.cache_read_input_tokens ?? 0) * WEIGHTS.cacheRead +
    (u.output_tokens ?? 0) * WEIGHTS.output
  );
}

const ROLLOUT = /^rollout-.*\.jsonl$/;

export function sessionFiles(transcriptPath) {
  if (ROLLOUT.test(path.basename(transcriptPath))) return rolloutFiles(transcriptPath);
  const logs = conversationLogs(transcriptPath);
  if (logs !== null) return { ...logs, subDir: null };
  let main = transcriptPath;
  if (path.basename(path.dirname(main)) === "subagents") {
    main = path.dirname(path.dirname(main)) + ".jsonl";
  }
  const subDir = path.join(main.replace(/\.jsonl$/, ""), "subagents");
  const files = [main];
  try {
    for (const f of fs.readdirSync(subDir))
      if (f.endsWith(".jsonl")) files.push(path.join(subDir, f));
  } catch {}
  return { main, subDir, files };
}

function rolloutFiles(transcriptPath) {
  const dir = path.dirname(transcriptPath);
  const session = sessionOf(transcriptPath);
  let rollouts = [];
  try {
    rollouts = fs.readdirSync(dir).filter((f) => ROLLOUT.test(f));
  } catch {}
  const own = rollouts.find((f) => session !== null && f.endsWith(`-${session}.jsonl`));
  const main = own === undefined ? transcriptPath : path.join(dir, own);
  const files = [main];
  for (const f of rollouts) {
    const file = path.join(dir, f);
    if (file !== main && session !== null && sessionOf(file) === session) files.push(file);
  }
  return { main, subDir: null, files };
}

// why: a rollout's first record also holds the session's base instructions, tens of kilobytes;
// the session's id is among its first keys.
function sessionOf(file) {
  const head = Buffer.alloc(1024);
  let read = 0;
  try {
    const fd = fs.openSync(file, "r");
    read = fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
  } catch {
    return null;
  }
  return /"session_id":"([^"]+)"/.exec(head.subarray(0, read).toString("utf8"))?.[1] ?? null;
}

export function emptyState() {
  return {
    offset: 0,
    lastId: null,
    total: 0,
    counts: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, reasoning: 0 },
    turns: 0,
    model: null,
    pending: {},
    recent: [],
    calls: [],
  };
}

export function scan(file, s) {
  for (const line of appended(file, s).split("\n")) {
    const rec = parsed(line);
    if (rec === null) continue;
    if (rec.info?.role || rec.role || rec.tokens) noteOpenCode(rec, s);
    else if (rec.payload !== undefined) noteRollout(rec, s);
    else if (rec.step_index !== undefined) noteStep(rec, s);
    else if (rec.message?.usage || rec.type === "assistant") noteAssistant(rec, s);
    else noteResults(rec, s);
  }
  return s;
}

function count(s, u) {
  s.total += weighted(u);
  s.counts.input += u.input_tokens ?? 0;
  s.counts.output += u.output_tokens ?? 0;
  s.counts.cacheRead += u.cache_read_input_tokens ?? 0;
  s.counts.cacheWrite += u.cache_creation_input_tokens ?? 0;
  if (s.counts.reasoning !== null)
    s.counts.reasoning =
      u.reasoning_output_tokens == null ? null : s.counts.reasoning + u.reasoning_output_tokens;
  s.turns++;
}

function noteOpenCode(rec, s) {
  const info = rec.info ?? rec;
  if ((info.role ?? info.type) !== "assistant" || !info.tokens) return;
  const id = info.id;
  if (id && s.lastId === id) return;
  s.lastId = id;
  const t = info.tokens;
  if (!Number.isFinite(t.input) || !Number.isFinite(t.output)) return;
  count(s, openCodeUsage(t));
  s.model = info.modelID ?? info.model?.id ?? s.model;
}

export function openCodeUsage(t) {
  return {
    input_tokens: t.input,
    output_tokens: (t.output ?? 0) + (t.reasoning ?? 0),
    reasoning_output_tokens: t.reasoning,
    cache_read_input_tokens: t.cache?.read,
    cache_creation_input_tokens: t.cache?.write,
  };
}

export function records(file) {
  const text = fs.readFileSync(file, "utf8").trim();
  const value = parsed(text);
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.messages)) return value.messages;
  if (value) return [value];
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const messageId = (item) =>
  item.message?.id ?? item.info?.id ?? item.payload?.response_id ?? item.id ?? Symbol();

function responses(items) {
  const messages = new Map();
  for (const item of items) {
    if (
      item.type === "assistant" ||
      item.type === "token_usage_record" ||
      (item.info ?? item).role === "assistant"
    )
      messages.set(messageId(item), item);
  }
  return messages.values();
}

export function measureRecords(items) {
  const s = emptyState();
  for (const item of responses(items)) {
    if (!hasUsage(item)) throw new Error("incomplete transcript usage");
    if (item.type === "token_usage_record") noteRollout(item, s);
    else if (item.message?.usage) noteAssistant(item, s);
    else noteOpenCode(item, s);
  }
  return s;
}

function hasUsage(item) {
  const usage = item.message?.usage ?? item.payload?.usage;
  if (usage)
    return Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens);
  const t = (item.info ?? item).tokens;
  return [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write].every(
    Number.isSafeInteger,
  );
}

function appended(file, s) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return "";
  }
  if (st.size < s.offset) Object.assign(s, emptyState());
  if (st.size === s.offset) return "";
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(st.size - s.offset);
  fs.readSync(fd, buf, 0, buf.length, s.offset);
  fs.closeSync(fd);
  const text = buf.toString("utf8");
  // why: the last line may still be half-written; it is read whole on the next call.
  const whole = text.slice(0, text.lastIndexOf("\n") + 1);
  s.offset += Buffer.byteLength(whole);
  return whole;
}

function parsed(line) {
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function contentOf(rec) {
  return Array.isArray(rec.message?.content) ? rec.message.content : [];
}

function noteAssistant(rec, s) {
  notePending(rec, s);
  const u = rec.message?.usage;
  const id = rec.message?.id;
  // why: one API message is written as several lines with the same id; count it once.
  if (!u || !id || id === s.lastId) return;
  s.lastId = id;
  count(s, u);
  if (typeof rec.message.model === "string") s.model = rec.message.model;
}

function notePending(rec, s) {
  for (const b of contentOf(rec)) {
    if (b.type === "tool_use" && b.name === "Bash" && typeof b.input?.command === "string") {
      s.pending[b.id] = b.input.command;
    }
  }
  forgetOldest(s);
}

function forgetOldest(s) {
  const ids = Object.keys(s.pending);
  for (const id of ids.slice(0, Math.max(0, ids.length - PENDING))) delete s.pending[id];
}

function noteResults(rec, s) {
  for (const b of contentOf(rec)) {
    if (b.type === "tool_result" && b.tool_use_id in s.pending) settle(s, b.tool_use_id, b.content);
  }
}

function settle(s, id, content) {
  const hash = hashOf(content);
  for (const command of [].concat(s.pending[id])) s.recent.push({ command, hash });
  delete s.pending[id];
  while (s.recent.length > RECENT) s.recent.shift();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n");
}

function hashOf(content) {
  return createHash("sha1").update(textOf(content).slice(0, 20_000)).digest("hex");
}

function noteRollout(rec, s) {
  const p = rec.payload ?? {};
  if (rec.type === "token_usage_record") noteResponse(p, s);
  else if (rec.type === "response_item") noteRolloutItem(p, s);
}

function noteResponse(p, s) {
  if (!p.usage || (p.response_id !== undefined && p.response_id === s.lastId)) return;
  s.lastId = p.response_id ?? null;
  count(s, codexUsage(p.usage));
  if (typeof p.model === "string") s.model = p.model;
}

// why: Codex's input count includes the cached part; the weights are written for Claude's
// keys, which hold the two apart.
function codexUsage(u) {
  const cached = u.cached_input_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: u.cache_write_input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    reasoning_output_tokens: u.reasoning_output_tokens,
  };
}

// why: Codex stamps a result with how long the command took and, when the model prints the whole
// result, with a random chunk id; both differ between two runs of one command.
const RUN_STAMPS = /^Wall time [\d.]+ seconds$|"chunk_id":"[^"]*"|"wall_time_seconds":[\d.e+-]+/gm;
const CALLS = new Set(["custom_tool_call", "function_call"]);
const CALL_OUTPUTS = new Set(["custom_tool_call_output", "function_call_output"]);

function noteRolloutItem(p, s) {
  if (CALLS.has(p.type) && typeof p.call_id === "string") {
    s.pending[p.call_id] = commandsOf(p);
    forgetOldest(s);
  } else if (CALL_OUTPUTS.has(p.type) && p.call_id in s.pending) {
    settle(s, p.call_id, textOf(p.output).replaceAll(RUN_STAMPS, ""));
  }
}

// why: a rollout records a shell call as the snippet the model wrote
// (`tools.exec_command({cmd:"…"})`, one or several in a call) or as a tool's JSON arguments,
// while a hook is sent the bare command, and the stall check compares bare commands. A command
// the snippet holds in a variable is not seen; a call with no literal stays as it was written.
const CMD_LITERAL = /\bcmd:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;

function commandsOf(p) {
  const written = String(p.input ?? p.arguments ?? "");
  const args = p.type === "function_call" ? (parsed(written) ?? {}) : {};
  const named = args.cmd ?? args.command;
  if (typeof named === "string") return [named];
  const code = typeof args.code === "string" ? args.code : written;
  const commands = [...code.matchAll(CMD_LITERAL)].map(([, literal]) => unquoted(literal));
  return commands.length > 0 ? commands : [code];
}

function unquoted(literal) {
  if (literal.startsWith("'")) return literal.slice(1, -1).replaceAll(/\\(.)/g, "$1");
  return parsed(literal) ?? literal.slice(1, -1);
}

// why: Antigravity stamps a result with when the command started and ended.
const STEP_STAMPS = /^(?:Created|Completed) At: .*$/gm;

// why: a log names no call in a result, so the results after a model step are taken as its
// calls' in order; the next model step starts the count again.
function noteStep(rec, s) {
  if (rec.type !== "PLANNER_RESPONSE") {
    if (rec.source !== "MODEL" || s.calls.length === 0) return;
    const command = s.calls.shift();
    if (command === null) return;
    s.pending.step = command;
    settle(s, "step", String(rec.content ?? "").replaceAll(STEP_STAMPS, ""));
    return;
  }
  const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
  s.calls = calls.map((call) =>
    call.name === "run_command" && typeof call.args?.CommandLine === "string"
      ? call.args.CommandLine
      : null,
  );
  const id = `step-${rec.step_index}`;
  if (id === s.lastId || typeof rec.input_tokens !== "number") return;
  s.lastId = id;
  s.total += weighted({
    input_tokens: rec.input_tokens,
    cache_read_input_tokens: rec.cache_read_tokens,
    output_tokens: rec.output_tokens,
  });
  s.turns += 1;
  if (typeof rec.model === "string") s.model = rec.model;
}

function usage(transcriptPath) {
  const agents = sessionFiles(transcriptPath).files.map((file) =>
    file.endsWith(".json") ? measureRecords(records(file)) : scan(file, emptyState()),
  );
  const byModel = {};
  for (const a of agents) {
    const model = a.model ?? "unknown";
    byModel[model] = (byModel[model] ?? 0) + a.total;
  }
  return {
    tokens: agents.reduce((sum, a) => sum + a.total, 0),
    turns: agents.reduce((sum, a) => sum + a.turns, 0),
    agents: agents.length - 1,
    byModel,
  };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const transcript = process.argv[2] ?? process.env.CLAUDE_TRANSCRIPT_PATH;
  if (!transcript) {
    console.error("usage: usage.mjs <transcript.jsonl>  (or set CLAUDE_TRANSCRIPT_PATH)");
    process.exit(64);
  }
  const u = usage(transcript);
  const m = (n) => `${(n / 1e6).toFixed(1)}M`;
  if (!u.turns) {
    console.log("tokens=unknown turns=unknown");
    process.exit(0);
  }
  console.log(`tokens=${m(u.tokens)} turns=${u.turns} agents=${u.agents}`);
  for (const [model, n] of Object.entries(u.byModel).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${model} ${m(n)}`);
  }
}
