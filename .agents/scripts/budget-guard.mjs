#!/usr/bin/env node
// PreToolUse hook: stops a sub-agent, or a whole session, that has used too much or is stuck.
//
// Usage is read from the session's transcripts by usage.mjs: <session>.jsonl plus
// <session>/subagents/*.jsonl, in "input-token equivalents" (input 1, cache write 1.25, cache
// read 0.1, output 5) and in turns (assistant messages).
//
//   stall       → the same Bash command, run twice with the same result, is blocked the third
//                 time: running it again changes nothing, so the agent must do something else.
//   agent limit → a sub-agent past its token or turn limit gets every tool call blocked except
//                 `git add|commit|push` and `gh issue|pr comment`, so it can save its work and
//                 report; the rest of the session runs on.
//   soft limit  → every tool call is blocked except `gh issue|pr comment`, so the agent can post
//                 its handoff and stop.
//   hard limit  → (soft × 1.2, or run time past the limit + 30 min) the whole session process
//                 group is killed.
//
// Run time counts only active time: a gap of more than 30 minutes between two tool calls (a
// session waiting overnight for a person) is not counted, and neither is time the computer
// slept, measured on the same monotonic clock clock.mjs uses (a laptop with its lid closed
// wakes for seconds at a time, so wall-clock gaps stay short while hours pass).
//
// On Codex (codex-hook.mjs runs this hook there) the transcripts are the session's rollouts, a
// sub-agent's call names its own rollout, and the hard limit kills nothing: nothing was measured
// about which processes share a group with a Codex hook, so it blocks as the soft limit does.
// On Antigravity (agy-hook.mjs runs this hook there) the transcripts are the logs of the
// session's conversations, a sub-agent's call names its own log, and the hard limit blocks in
// the same way.
//
// OpenCode supplies session token counters and hashed shell results, never a process
// group to kill. SIMLOCK_BUDGET_* takes precedence over the legacy settings below.
//   CLAUDE_BUDGET_AGENT_TOKENS  default 15000000   (0 disables the agent token limit)
//   CLAUDE_BUDGET_AGENT_TURNS   default 300        (0 disables the agent turn limit)
//   CLAUDE_BUDGET_TOKENS        default 120000000  (0 disables the session token limit)
//   CLAUDE_BUDGET_HOURS         default 10         (0 disables the time limit)
//
// Session exemption: the maintainer may lift the session time and token limits, soft and hard,
// for one session by its id, such as a long-running coordinating session. It lifts a cost limit,
// so only the maintainer grants it, in their own terminal. --exempt refuses when stdin is not a
// terminal, so an agent's plain Bash call fails; that stops a slip, not an agent set on it (a
// pseudo-terminal, or writing the file, gets past it). What forbids it is delivery rule 20: an
// agent never grants one, to itself or to another session, and never writes the file. In an exempt session the stall check
// still runs, and each sub-agent keeps its own agent limits. The exemption is lost when the
// session id changes (/clear, or a resume that forks the session). A session that needs this is
// too long, and pays for its whole conversation at every turn: prefer a fresh one (the `desk`
// skill coordinates with none).
//   node .agents/scripts/budget-guard.mjs --exempt <session-id>    grant (from a terminal)
//   node .agents/scripts/budget-guard.mjs --exemptions             list, with when each was granted
//   node .agents/scripts/budget-guard.mjs --unexempt <session-id>  remove
// Grants are kept in claude-budget-exempt.json in the git common dir of the clone this script is
// in, shared by its worktrees and never tracked, whatever directory a tool call runs in; the hook
// reads it only once a session limit is reached.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { awakeMs } from "./awake.mjs";
import { emptyState, scan, sessionFiles, weighted, openCodeUsage } from "./usage.mjs";

const limit = (name, fallback) =>
  Number(process.env[`SIMLOCK_BUDGET_${name}`] ?? process.env[`CLAUDE_BUDGET_${name}`] ?? fallback);
const LIMIT_AGENT_TOKENS = limit("AGENT_TOKENS", 15_000_000);
const LIMIT_AGENT_TURNS = limit("AGENT_TURNS", 300);
const LIMIT_TOKENS = limit("TOKENS", 120_000_000);
const LIMIT_HOURS = limit("HOURS", 10);
const HARD_FACTOR = 1.2;
const HARD_GRACE_MS = 30 * 60 * 1000;
const IDLE_GAP_MS = 30 * 60 * 1000;
const STALL_REPEATS = 2;
const EXEMPT_FILE = "claude-budget-exempt.json";
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// why: found from this script, not from a tool call's cwd, so a call made outside the clone still
// finds the grant instead of being killed at the hard limit.
function exemptFile() {
  const cwd = path.dirname(fileURLToPath(import.meta.url));
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return path.join(path.resolve(cwd, common), EXEMPT_FILE);
  } catch {
    return null;
  }
}

function readExempt(file) {
  try {
    const grants = JSON.parse(fs.readFileSync(file, "utf8"));
    return grants !== null && typeof grants === "object" ? grants : {};
  } catch {
    return {};
  }
}

function writeExempt(file, grants) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(grants, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function listGrants(file) {
  const grants = readExempt(file);
  const ids = Object.keys(grants);
  if (ids.length === 0) process.stdout.write("no exempt sessions\n");
  for (const key of ids)
    process.stdout.write(`${key}  granted ${grants[key]?.grantedAt ?? "at an unknown time"}\n`);
  return 0;
}

function removeGrant(file, id) {
  const grants = readExempt(file);
  delete grants[id];
  writeExempt(file, grants);
  process.stdout.write(`${id} is no longer exempt\n`);
  return 0;
}

function grant(file, id) {
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "budget-guard: --exempt lifts a session's cost limit, so only the maintainer grants it, in their own terminal; it refuses to run without one.\n",
    );
    return 2;
  }
  const grants = readExempt(file);
  grants[id] = { grantedAt: new Date().toISOString() };
  writeExempt(file, grants);
  process.stdout.write(`${id} is exempt from the session time and token limits\n`);
  return 0;
}

const COMMANDS = { "--exempt": grant, "--unexempt": removeGrant };

function exemptCommand(flag, id) {
  const file = exemptFile();
  if (file === null) {
    process.stderr.write("budget-guard: this script is not inside a git checkout.\n");
    return 1;
  }
  if (flag === "--exemptions") return listGrants(file);
  const command = Object.hasOwn(COMMANDS, flag) ? COMMANDS[flag] : null;
  if (command === null || !SESSION_ID.test(id ?? "")) {
    process.stderr.write(
      "usage: budget-guard.mjs --exempt <session-id> | --unexempt <session-id> | --exemptions\n",
    );
    return 1;
  }
  return command(file, id);
}

if (process.argv.length > 2) process.exit(exemptCommand(process.argv[2], process.argv[3]));

const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
if ((!input.transcript_path && !input.meter) || !input.session_id) process.exit(0);

const { main, subDir, files } = input.meter
  ? { main: "opencode", subDir: null, files: [] }
  : sessionFiles(input.transcript_path);

const stateFile = path.join(os.tmpdir(), `claude-budget-${input.session_id}.json`);
let state = { activeMs: 0, lastSeen: null, lastAwake: null, files: {} };
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch {}

if (input.meter) {
  const s = (state.files[main] ??= emptyState());
  const t = input.meter;
  if (input.result) {
    const command = input.result.command.replace(/^export SIMLOCK_GH_AGENT=[\w-]+\n/, "");
    s.recent = [...s.recent.slice(-5), { command, hash: input.result.hash }];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    process.exit(0);
  }
  s.total = weighted(openCodeUsage(t));
  if (input.messageID && s.lastId !== input.messageID) {
    s.lastId = input.messageID;
    s.turns++;
  }
}
for (const file of files) {
  const s = (state.files[file] ??= emptyState());
  for (const [key, value] of Object.entries(emptyState())) s[key] ??= value;
  scan(file, s);
}
const now = Date.now();
const awake = awakeMs();
const wallGap = typeof state.lastSeen === "number" ? now - state.lastSeen : 0;
// why: the awake gap excludes sleep; the wall gap is the fallback when python3 is missing.
const gap =
  awake !== null && typeof state.lastAwake === "number"
    ? Math.max(0, awake - state.lastAwake)
    : wallGap;
if (gap > 0 && gap <= IDLE_GAP_MS) state.activeMs = (state.activeMs ?? 0) + gap;
state.lastSeen = now;
state.lastAwake = awake;
fs.writeFileSync(stateFile, JSON.stringify(state));

const fmt = (n) => `${(n / 1e6).toFixed(1)}M`;
const cmd = input.tool_input?.command ?? "";

// why: inside a Claude Code sub-agent, transcript_path can be the session's own and agent_id
// names the sub-agent's file; a Codex sub-agent's transcript_path is its own rollout, and an
// Antigravity sub-agent's its own log.
const claude = subDir !== null;
const agentFile = input.meter
  ? main
  : typeof input.agent_id === "string" && claude
    ? path.join(subDir, `agent-${input.agent_id.replace(/^agent-/, "")}.jsonl`)
    : input.transcript_path !== main
      ? input.transcript_path
      : null;
const me = state.files[agentFile ?? main] ?? emptyState();

if (input.tool_name === "Bash" && cmd !== "") {
  const same = me.recent.filter((r) => r.command === cmd).slice(-STALL_REPEATS);
  if (same.length === STALL_REPEATS && same.every((r) => r.hash === same[0].hash)) {
    process.stderr.write(
      `Stall: you ran this exact command ${STALL_REPEATS} times and got the same result both ` +
        `times. Running it again changes nothing. Do something else: fix the cause, wait for ` +
        `the process you started in the foreground, or stop and hand off with what you have.\n`,
    );
    process.exit(2);
  }
}

const used = Object.values(state.files).reduce((a, s) => a + s.total, 0);
const elapsedMs = state.activeMs ?? 0;
const limitMs = LIMIT_HOURS * 3600 * 1000;
const overTokens = LIMIT_TOKENS > 0 && used >= LIMIT_TOKENS;
const overTime = LIMIT_HOURS > 0 && elapsedMs >= limitMs;
// why: the session total and the hard kill cover sub-agents too, so an exemption that skipped
// only the main transcript's calls would still let a sub-agent's call stop the whole session.
const exempt =
  (overTokens || overTime) && Object.hasOwn(readExempt(exemptFile() ?? ""), input.session_id);

if ((!overTokens && !overTime) || exempt) {
  if (agentFile === null) process.exit(0);
  const overAgentTokens = LIMIT_AGENT_TOKENS > 0 && me.total >= LIMIT_AGENT_TOKENS;
  const overAgentTurns = LIMIT_AGENT_TURNS > 0 && me.turns >= LIMIT_AGENT_TURNS;
  if (!overAgentTokens && !overAgentTurns) process.exit(0);
  const saving = /^\s*(?:cd \S+ && )?(?:git (?:add|commit|push)|gh (?:issue|pr) comment)\b/;
  if (input.tool_name === "Bash" && saving.test(cmd)) process.exit(0);
  const why = overAgentTokens
    ? `used ${fmt(me.total)} of its ${fmt(LIMIT_AGENT_TOKENS)} budget tokens`
    : `took ${me.turns} turns of its ${LIMIT_AGENT_TURNS}`;
  process.stderr.write(
    `Budget limit reached: this agent ${why}. Stop now. Commit and push what you have (git add, ` +
      `commit and push are still allowed), then end with your report block, with "budget" under open.\n`,
  );
  process.exit(2);
}

const why = overTokens
  ? `used ${fmt(used)} of ${fmt(LIMIT_TOKENS)} budget tokens`
  : `ran ${(elapsedMs / 3600000).toFixed(1)}h of ${LIMIT_HOURS}h active`;

const hard =
  (LIMIT_TOKENS > 0 && used >= LIMIT_TOKENS * HARD_FACTOR) ||
  (LIMIT_HOURS > 0 && elapsedMs >= limitMs + HARD_GRACE_MS);
if (hard && claude && !process.env.SIMLOCK_HARNESS) {
  process.stderr.write(`budget-guard: hard limit hit (${why}); killing session.\n`);
  try {
    const pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.ppid)])
      .toString()
      .trim();
    if (pgid) process.kill(-Number(pgid), "SIGTERM");
  } catch {}
  process.kill(process.ppid, "SIGTERM");
  process.exit(2);
}

if (input.tool_name === "Bash" && /^\s*gh (issue|pr) comment\b/.test(cmd)) process.exit(0);
process.stderr.write(
  `Budget limit reached: this session ${why}. Stop now. ` +
    `Post a "## Handoff" comment on each issue you were working on (gh issue comment / gh pr comment ` +
    `are still allowed) saying where you stopped, then end your turn. Do not start new work.\n`,
);
process.exit(2);
