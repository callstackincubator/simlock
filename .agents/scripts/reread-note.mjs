#!/usr/bin/env node
// PostToolUse hook (Read, Bash): tells an agent that it read the same lines before. Over four
// days up to 2026-12-15, 647 of 3,836 read calls on one machine re-read what the same agent
// already had. A note, never a refusal: the read has run, and the next one can be skipped.
//
//   You read src/core/registry.ts lines 1-200 at turn 12; it has not changed.
//
// A read is the Read tool's `file_path` with the lines its answer says it returned (its `offset`
// and `limit` when the answer names none), or a Bash read as
// file-reads.mjs finds it (`cat`, `sed -n 'a,bp'`, `head -n`; never one a pipe cuts). It is a
// re-read when an earlier read by the same agent covers its lines (the whole file covers every
// range) and the file's size and modification time are what they were then: an Edit, a Write, a
// commit, a checkout or a formatter that changes the file makes the next read a first one. A
// turn is one assistant message of the agent's transcript, as usage.mjs counts it. The reads
// from before a compaction are forgotten: the transcript's `compact_boundary` line marks one,
// in a session's file and in a sub-agent's. A call with no transcript gets no note.
//
// State lives in $TMPDIR/claude-reads-<session>[-<agent>].json: how far the transcript was read,
// the turn, and each file's reads. At most NOTES notes go with one call.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WHOLE, fileReads } from "./file-reads.mjs";

const NOTES = 5;

const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
if (!input.session_id || typeof input.transcript_path !== "string") process.exit(0);

const reads = readsOf(input.tool_name, input.tool_input ?? {});
if (reads.length === 0) process.exit(0);

const key = [input.session_id, input.agent_id]
  .filter(Boolean)
  .join("-")
  .replace(/[^\w-]/g, "_");
const stateFile = path.join(os.tmpdir(), `claude-reads-${key}.json`);
let state = { offset: 0, turns: 0, lastId: null, files: {} };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) };
} catch {}
scanTranscript(transcriptOf(input), state);

const notes = [];
for (const read of reads) {
  let stat;
  try {
    stat = fs.statSync(read.file);
  } catch {
    continue;
  }
  if (!stat.isFile()) continue;
  let seen = state.files[read.file];
  if (seen === undefined || seen.mtime !== stat.mtimeMs || seen.size !== stat.size)
    seen = state.files[read.file] = { mtime: stat.mtimeMs, size: stat.size, ranges: [] };
  const before = seen.ranges.find(([from, to]) => from <= read.from && to >= read.to);
  if (before === undefined) seen.ranges.push([read.from, read.to, state.turns]);
  else if (before[2] !== state.turns)
    notes.push(`You read ${read.name} ${spanOf(read)} at turn ${before[2]}; it has not changed.`);
}
fs.writeFileSync(stateFile, JSON.stringify(state));
if (notes.length === 0) process.exit(0);

console.log(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: notes.slice(0, NOTES).join("\n"),
    },
  }),
);

function readsOf(tool, args) {
  if (tool === "Bash" && typeof args.command === "string")
    return fileReads(args.command, typeof input.cwd === "string" ? input.cwd : process.cwd());
  if (tool !== "Read" || typeof args.file_path !== "string") return [];
  return [{ name: args.file_path, file: path.resolve(args.file_path), ...linesOf(args) }];
}

// why: the Read tool cuts a long file short, and its answer says which lines it returned.
function linesOf(args) {
  const got = input.tool_response?.file ?? {};
  const positive = (...values) => values.map(Number).find((n) => n > 0);
  const from = positive(got.startLine, args.offset) ?? 1;
  const count = positive(got.numLines, args.limit);
  const end = count === undefined ? WHOLE : from + count - 1;
  return { from, to: end < (got.totalLines ?? WHOLE) ? end : WHOLE };
}

function spanOf({ from, to }) {
  if (to !== WHOLE) return `lines ${from}-${to}`;
  return from === 1 ? "in full" : `from line ${from} to its end`;
}

// why: inside a sub-agent, transcript_path can be the session's own; agent_id names the sub-agent.
function transcriptOf({ transcript_path: file, agent_id: agent }) {
  if (typeof agent !== "string" || path.basename(path.dirname(file)) === "subagents") return file;
  return path.join(
    file.replace(/\.jsonl$/, ""),
    "subagents",
    `agent-${agent.replace(/^agent-/, "")}.jsonl`,
  );
}

// why: a transcript only grows, so each call reads the whole lines added since the last one.
function scanTranscript(file, s) {
  for (const line of addedTo(file, s).split("\n")) {
    const compacted = line.includes('"subtype":"compact_boundary"');
    if (!compacted && !line.includes('"type":"assistant"')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type === "system" && rec.subtype === "compact_boundary") s.files = {};
    const id = rec.type === "assistant" ? rec.message?.id : undefined;
    // why: one API message is written as several lines with the same id; count it once.
    if (typeof id === "string" && id !== s.lastId) {
      s.lastId = id;
      s.turns += 1;
    }
  }
}

function addedTo(file, s) {
  try {
    const size = fs.statSync(file).size;
    if (size < s.offset) Object.assign(s, { offset: 0, turns: 0, lastId: null, files: {} });
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - s.offset);
    fs.readSync(fd, buf, 0, buf.length, s.offset);
    fs.closeSync(fd);
    const added = buf.subarray(0, buf.lastIndexOf(10) + 1);
    s.offset += added.length;
    return added.toString("utf8");
  } catch {
    return "";
  }
}
