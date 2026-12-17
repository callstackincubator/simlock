#!/usr/bin/env node
// SubagentStop hook and result validator: a worker's assignment selects the expected report.
// A bound T3 reviewer lists independent task IDs; old transcripts record the calls. A local
// stage agent may not stop before its last message is its report
// block. The block's first key names the agent:
//
//   implementer         issue: <N> ...
//   reviewer            PR: #<M>  Round: ...
//   hardware-verifier   PR: #<M>  Hardware: ...
//
// An implementer's `mode: audit` report must also hold its `audit:` line: an audit given fixes
// as well once did the fixes and skipped the audit. That line's `probed <p>/<t>` must show every
// test it added or changed probed: audits that skipped the probe left half of all review
// findings to the reviewers. Unless its Assessment is incomplete, an implementer's `cycles
// <b>/<t>` with b < t lists the t - b Tests lines not built under `remaining`, or an `open` line
// `spec needs: ...`, and a build's that lists `remaining` lines has that count; an audit's
// `donewhen <k>/<n>` or `covered <c>/<f>` short of its total has an `open` line per missing one. A reviewer's `Rerun:` starts with `round 2`, `fix-check` or `none`;
// its Spec, Code and Claims review counts each start with `<n> findings (<b> blocking` or
// `skipped`; and the first path after `Findings file:` exists (relative paths from the agent's
// cwd); words after any of the three are not read. A report that names no path needs one only
// when its Assessment is complete and it is no round 2 or fix-check that found nothing.
//
// A reviewer's round 1 or round 2 whose run started no lens agent is sent back to start the
// lenses the round owes, whatever its Assessment says: the run's own transcript shows the Agent
// calls it made. A fix-check is sent back the same way when its run started no code lens and the
// fix changed a code or test line (semantic-lines.mjs) or nothing shows what it changed (never the
// close-out, whose prompt holds `close-out: true`: the coordinator makes it alone); a rerun
// for a `missing:` scope too, as the line is free text nothing can read a lens from. Sent back
// once already, a report that still says incomplete may stop, so a run that cannot start a lens
// ends; a prompt that prohibits sub-agents gets a report labelled self-check (reviewer.md).
// Other agents stop freely. Claude Code ends the turn anyway after eight blocks in a row.
//
// On Codex the run's transcript is a rollout (codex-hook.mjs hands this script the stop). It
// holds the run's prompt encrypted, so the round is the report's own `Round:` and nothing is
// read from the prompt (`close-out: true`, `previous:`, a ban on sub-agents); a lens is a
// `spawn_agent` call that names a lens agent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { reportedPaths } from "./local-paths.mjs";
import { semanticLines } from "./semantic-lines.mjs";
import { reviewWorkers } from "./delivery-reports.mjs";
import { workerRole } from "./worker-role.mjs";

const OWED = "spawn the lenses this round owes";
const DELEGATION_BAN =
  /\b(?:prohibit\w*|forbid\w*|no|without|not use|never use|do not (?:use|start|spawn)|don't (?:use|start|spawn))\s+(?:any\s+)?(?:sub-?agents?|delegation)\b/i;
const LENS_TYPES = new Set(["spec-reviewer", "code-reviewer", "claims-reviewer"]);
const REPORT = {
  implementer: /^issue: \d+/m,
  reviewer: /^PR: #\d+\s+Round:/m,
  "hardware-verifier": /^PR: #\d+\s+Hardware:/m,
};

// why: each check returns its block reason or null; the first reason found is the one given.
const IMPLEMENTER_CHECKS = [
  cyclesDefect,
  auditCount("donewhen", "Done when line"),
  auditCount("covered", "changed function no test covers"),
];
const REVIEWER_CHECKS = [rerunDefect, lensCountsDefect, findingsFileDefect];

const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
const role = workerRole(input);
input.agent_type = role === "hardware-fix" ? "implementer" : role;
const shape = REPORT[input.agent_type];
const message = input.last_assistant_message ?? "";
if (shape === undefined) process.exit(0);
let blocked = false;

if (!shape.test(message)) {
  block(
    "You stopped without your report block. If a helper agent or a command you started is " +
      "still running, wait for it in the foreground. Then finish the work and end with the " +
      "report block your instructions define, and nothing after it.",
  );
} else if (input.agent_type === "reviewer" && lensDefect() !== null) {
  block(lensDefect());
} else if (
  input.agent_type === "reviewer" &&
  !/^Assessment: (complete|incomplete)\b/m.test(message)
) {
  block(
    "Report Assessment: complete or incomplete with missing scope; budget exhaustion is not a pass.",
  );
} else if (input.agent_type === "reviewer" && reviewerDefect() !== null) {
  block(reviewerDefect());
} else if (/\bmode: audit\b/.test(message) && !/^Assessment: incomplete\b/m.test(message)) {
  const audit = /^audit: .*$/m.exec(message);
  const probed = audit === null ? null : /\bprobed (\d+)\/(\d+)/.exec(audit[0]);
  if (audit === null) {
    block(
      "Your report is an audit's but has no `audit:` line, so the audit did not run. Do the " +
        "audit in .agents/skills/implement/references/audit.md for the assigned range, then report again with its `audit:` line.",
    );
  } else if (probed === null) {
    block(
      "Your `audit:` line has no `probed` count. Probe every test you added or changed as " +
        ".agents/skills/implement/references/audit.md says, then report again with `probed <probed>/<tests>`.",
    );
  } else if (Number(probed[1]) < Number(probed[2])) {
    block(
      `You probed ${probed[1]} of ${probed[2]} tests. Probe the rest as .agents/skills/implement/references/audit.md ` +
        "says: break the code each covers, run its file, see it fail on its assertion, restore.",
    );
  }
}

if (!blocked && input.agent_type === "implementer" && !/^Assessment: incomplete\b/m.test(message)) {
  const defect = implementerDefect();
  if (defect !== null) block(defect);
}

function implementerDefect() {
  return firstDefect(IMPLEMENTER_CHECKS);
}

function reviewerDefect() {
  return firstDefect(REVIEWER_CHECKS);
}

function firstDefect(checks) {
  for (const check of checks) {
    const defect = check();
    if (defect !== null) return defect;
  }
  return null;
}

function cyclesDefect() {
  if (/^observed: \S/m.test(message) && !/\bcycles:/.test(message)) return null;
  const cycles = /\bcycles: (\d+)\/(\d+)/.exec(message);
  // why: legacy builders without an outcome line still use cumulative cycle counts.
  if (cycles === null && /\bmode: build\b/.test(message) && items("remaining").length > 0) {
    return (
      "Your build report lists `remaining` lines but no `cycles: <built>/<Tests lines>`, two " +
      "numbers. Report again with them."
    );
  }
  const missing = cycles === null ? 0 : Number(cycles[2]) - Number(cycles[1]);
  if (missing <= 0 || items("remaining").length >= missing) return null;
  if (items("open").some((l) => l.startsWith("spec needs:"))) return null;
  return (
    `Your report says \`cycles ${cycles[1]}/${cycles[2]}\`: list the ${missing} Tests lines not ` +
    "built under `remaining`, in build order, or name what stops them under `open` as " +
    "`spec needs: <line>`."
  );
}

function auditCount(name, what) {
  return () => {
    const audit = /^audit: .*$/m.exec(message)?.[0] ?? "";
    const count = new RegExp(`\\b${name} (\\d+)/(\\d+)`).exec(audit);
    if (count === null || items("open").length >= Number(count[2]) - Number(count[1])) return null;
    return (
      `Your \`audit:\` line says \`${name} ${count[1]}/${count[2]}\`: give each ${what} left ` +
      "under `open`, with why, or finish it and count it."
    );
  };
}

// why: a round 1 or 2 nobody but the coordinator read is not the blind review, yet such reports
// came back as complete (PR #1862 round 1) and as incomplete, which parks the delivery.
function lensDefect() {
  if (input.assignment) return assignmentDefect();
  const run = reviewerRun();
  const owed = run === null ? null : owedBy(run);
  if (owed === null) return null;
  if (run.sentBack && /^Assessment: incomplete\b/m.test(message)) return null;
  // why: a user who prohibits delegation gets the self-check reviewer.md asks for instead.
  if (DELEGATION_BAN.test(run.prompt) && /\bself-check\b/i.test(message)) return null;
  return (
    `${owed}: ${OWED} (REVIEW.md, "Routing"), each with its ledger tag, wait for them in the ` +
    "foreground, then report again. A round the coordinator alone read is not a review, " +
    "whatever its Assessment says."
  );
}

// why: a delegated result carries completed task IDs, including across providers that
// expose no readable transcript. Missing evidence can never turn into a successful check.
function assignmentDefect() {
  if (/^Assessment: incomplete\b/m.test(message)) return null;
  const workers = reviewWorkers(message) ?? [];
  const ids = workers.map((w) => w.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => /^(none|skipped|unknown|-)$/i.test(id)))
    return "Give each independent lens its own completed worker ID";
  const lenses = workers.map((w) => w.lens);
  for (const name of ["Spec", "Code", "Claims"]) {
    if (
      /^\d/.test(lensCount(name)) &&
      !lenses.includes(name.toLowerCase()) &&
      !input.assignment.closeOut
    )
      return `Missing ${name} worker ID`;
  }
  return assignmentScope(lenses);
}

function assignmentScope(lenses) {
  if (input.assignment.refresh)
    return lenses.length ? null : "changed base requires independent review";
  const prompt = input.assignment.closeOut
    ? "close-out: true"
    : `previous: ${input.assignment.previous}`;
  return owedBy({ lenses, prompt, round: roundOf(""), dirs: [] });
}

function owedBy(run) {
  if (["1", "2"].includes(run.round)) {
    return run.lenses.length > 0 ? null : `Round ${run.round} ran no lens`;
  }
  if (run.lenses.includes("code")) return null;
  // why: the close-out is the coordinator's alone (REVIEW.md, the cap): it runs no lens.
  if (/^close-out: true$/m.test(run.prompt)) return null;
  const range = fixRange(run);
  const lines = range === null ? null : semanticLines(range);
  if (lines === null) {
    return "This fix-check ran no code lens, and nothing shows the fix it checked is mechanical (no readable inputs directory or `previous:` commit)";
  }
  const changed = Object.entries(lines);
  if (changed.length === 0) return null;
  const files = changed.map(([file, n]) => `${file} (${n} lines)`).join(", ");
  return `The fix changed code or test lines in ${files}, and this fix-check ran no code lens`;
}

// why: the inputs directory of the reported commit pins the range, mapped across a rebase; a
// prompt also names an earlier check's, which comes first. A run that built none is judged by
// what its prompt and its report name.
function fixRange({ dirs, prompt }) {
  if (input.assignment?.previous) {
    const { previous, head, base } = input.assignment;
    return { cwd: input.cwd, previous, head, base };
  }
  const reported = /^PR: #\d+.*\bCommit:\s*`?([0-9a-f]{7,40})/m.exec(message)?.[1];
  if (reported === undefined) return null;
  const pinned = dirs.map(pinnedRange).findLast((range) => range?.head.startsWith(reported));
  if (pinned !== undefined) return { cwd: input.cwd, ...pinned };
  const previous = /\bprevious(?: commit)?:\s*`?([0-9a-f]{7,40})/i.exec(prompt)?.[1];
  if (previous === undefined) return null;
  return { cwd: input.cwd, previous, head: reported, base: "origin/main" };
}

function pinnedRange(dir) {
  const pinned = (name) => fs.readFileSync(path.join(dir, name), "utf8").trim();
  try {
    return { previous: pinned("previous"), head: pinned("commit"), base: pinned("base") };
  } catch {
    return null;
  }
}

// why: null when the run's transcript cannot be read, and then nothing is known about its lenses.
function reviewerRun() {
  let records;
  try {
    records = fs.readFileSync(transcriptPath(), "utf8").split("\n").map(record).filter(Boolean);
  } catch {
    return null;
  }
  if (records.some((r) => r.type === "session_meta")) return rolloutRun(records);
  const prompt = text(records.find((r) => r.type === "user")?.message?.content);
  const calls = records
    .filter((r) => r.type === "assistant")
    .flatMap((r) => r.message?.content ?? [])
    .filter((b) => b.type === "tool_use" && (b.name === "Agent" || b.name === "Task"));
  return {
    prompt,
    round: roundOf(prompt),
    lenses: calls.map((b) => lensOf(b.input ?? {})).filter((lens) => lens !== null),
    dirs: inputsDirs(JSON.stringify(records)),
    sentBack: records.some((r) => r.type === "user" && text(r.message?.content).includes(OWED)),
  };
}

function rolloutRun(records) {
  const items = records.filter((r) => r.type === "response_item").map((r) => r.payload ?? {});
  const said = items
    .filter((p) => p.type === "message" && p.role === "user")
    .map((p) => (p.content ?? []).map((b) => b.text ?? "").join("\n"));
  return {
    prompt: "",
    round: roundOf(""),
    lenses: items
      .filter((p) => p.type === "function_call" && p.name === "spawn_agent")
      .map((p) => lensOf({ subagent_type: record(p.arguments)?.agent_type }))
      .filter((lens) => lens !== null),
    dirs: inputsDirs(JSON.stringify(records)),
    sentBack: said.some((message) => message.includes(OWED)),
  };
}

function transcriptPath() {
  const named = input.agent_transcript_path;
  if (typeof named === "string") return named.replace(/^~(?=\/|$)/, os.homedir());
  const session = String(input.transcript_path ?? "").replace(/\.jsonl$/, "");
  return path.join(
    session,
    "subagents",
    `agent-${String(input.agent_id).replace(/^agent-/, "")}.jsonl`,
  );
}

function record(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function text(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
}

// why: the prompt's ledger tag names the round; the report's own `Round:` stands in for it.
function roundOf(prompt) {
  const first = prompt.replace(/^\s+/, "").split("\n")[0];
  return (
    /\bround=(\S+)/.exec(first)?.[1] ??
    /^round:\s*`?([\w-]+)/m.exec(prompt)?.[1] ??
    /^PR: #\d+\s+Round:\s*([\w-]+)/m.exec(message)?.[1] ??
    ""
  );
}

// why: a lens is a lens agent, or any agent whose prompt's tag gives it a lens's role.
function lensOf(call) {
  const first = String(call.prompt ?? "")
    .replace(/^\s+/, "")
    .split("\n")[0];
  if (LENS_TYPES.has(call.subagent_type)) return call.subagent_type.replace("-reviewer", "");
  return /\brole=(spec|code|claims)\b/.exec(first)?.[1] ?? null;
}

// why: in JSON a Windows path's separators are doubled backslashes.
function inputsDirs(json) {
  const records = json.replaceAll("\\\\", "/");
  const pr = /^PR: #(\d+)/m.exec(message)?.[1];
  const dir = new RegExp(`(?:[A-Za-z]:)?/[^\\s"'\\\\\`]*review-${pr}\\.\\w{6}`, "g");
  return [...new Set(records.match(dir) ?? [])];
}

function rerunDefect() {
  if (/^Rerun:\s*(?:round 2|fix-check|none)(?![\w-])/m.test(message)) return null;
  return "Your report's `Rerun:` line starts with `round 2`, `fix-check` or `none`. Report again with it.";
}

function lensCountsDefect() {
  const lens = ["Spec", "Code", "Claims"].find(
    (l) => !/^(?:\d+ (?:new )?findings? \(\d+ blocking\b|skipped(?![\w-]))/.test(lensCount(l)),
  );
  if (lens === undefined) return null;
  return (
    `Your report's \`${lens} review:\` is \`<n> findings (<b> blocking)\` or \`skipped\`. ` +
    "Report again with the counts."
  );
}

function lensCount(lens) {
  const value = new RegExp(
    `\\b${lens} review: (.+?)(?=\\s+(?:Spec|Code|Claims) review:|\\s*$)`,
    "m",
  ).exec(message)?.[1];
  return value ?? "";
}

// why: a first word with no extension and no folder (`none`, `not written`, `n/a`) names no file.
function findingsFileDefect() {
  const value = /^Findings file: *(.*?)\s*$/m.exec(message)?.[1] ?? "";
  const paths = reportedPaths(value);
  if (paths.some((file) => fs.existsSync(path.resolve(input.cwd ?? ".", file)))) return null;
  const named = /\.\w+$|[\\/].*[\\/]/.test(paths[0] ?? "");
  if (!named && (!/^Assessment: complete\b/m.test(message) || cleanLaterCheck())) return null;
  return (
    "Your report's `Findings file:` names no file on disk. Write the findings file REVIEW.md " +
    '"Measurement" describes and report its path.'
  );
}

// why: a round 2 or fix-check that found nothing adds nothing to the findings file the earlier
// check wrote, which the orchestrator already holds.
function cleanLaterCheck() {
  const round = /^PR: #\d+\s+Round:\s*([\w-]+)/m.exec(message)?.[1];
  if (round !== "2" && round !== "fix-check") return false;
  return ["Spec", "Code", "Claims"].every((l) =>
    /^(?:0 findings? \(0 blocking\)|skipped)(?![\w-])/.test(lensCount(l)),
  );
}

// why: a list key holds an inline value, or items indented under it; `none` is empty.
function items(key) {
  const lines = message.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at === -1) return [];
  const inline = lines[at].slice(key.length + 1).trim();
  const out = inline === "" || inline === "none" ? [] : [inline];
  for (const l of lines.slice(at + 1)) {
    if (!/^\s{2,}\S/.test(l)) break;
    if (l.trim() !== "none") out.push(l.trim());
  }
  return out;
}

function block(reason) {
  blocked = true;
  console.log(JSON.stringify({ decision: "block", reason }));
}
