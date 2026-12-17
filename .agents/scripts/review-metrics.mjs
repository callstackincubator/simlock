#!/usr/bin/env node
// `node .agents/scripts/review-metrics.mjs --pr <M> [--issue <N>] [--findings <file.json>] [--json]`:
// Prefer T3's journal for this PR (and pre-PR work with --issue). --routed disables
// transcript fallback; --local selects only legacy transcripts. Never
// add the two sources: the very same worker can appear in both.
//
// A run belongs to the PR when its prompt's first line is the ledger tag the deliver and review
// skills write, `ledger: pr=<M> issue=<N> stage=<stage> round=<round> role=<role> lens=<lens>`
// (keys in any order, any of them `-`), naming pr=<M> or, before the PR exists, issue=<N>. It
// reads every transcript under $CLAUDE_CONFIG_DIR/projects (default ~/.claude/projects),
// subagents' too, and counts each API message once (one message is written as several lines
// with the same id). Legacy cost uses token-prices.mjs; a model it does not list makes the
// cost unknown, never zero.
//
// --replay reports the runs tagged stage=replay instead (review-replay.sh); without it they are
// left out, so a replay never counts as the PR's delivery work.
//
// --findings validates the coordinator's findings file (`{"findings": [...]}`, each with id,
// role, class, outcome, path and, when present, round) and adds the outcome and class counts. --json prints the ledger
// (runs, totals, findings) instead of the summary lines.
//
// It also normalises each class and writes the file back when one changed, so the ledger counts
// one rule as one class: a class that starts with a rule file's name (docs/internal/agent-rules/)
// and a rule number becomes `<rule file> <n>`, and the words after it move to `detail`
// (`testing 3: error path` is class `testing 3`, detail `error path`). A class that names a rule
// file with no number, alone or before a colon, is refused.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsed, projectsRoot, tagOf, transcripts } from "./transcripts.mjs";
import { option } from "./cli-args.mjs";
import { metrics } from "./journal.mjs";

import { estimate } from "./token-prices.mjs";
const OUTCOMES = ["open", "fixed", "duplicate", "incorrect", "intentional", "nonblocking"];
const ROUNDS = ["1", "2", "fix-check"];

const args = process.argv.slice(2);
const pr = option("--pr");
const issue = option("--issue");
const findingsFile = option("--findings");
if (pr === null || !/^\d+$/.test(pr) || (issue !== null && !/^\d+$/.test(issue))) {
  console.error(
    "usage: review-metrics.mjs --pr <M> [--issue <N>] [--findings <file.json>] [--json] [--replay]",
  );
  process.exit(64);
}

if (args.includes("--local") && args.includes("--routed"))
  throw new Error("choose one measurement source");
const recorded = args.includes("--local") ? null : metrics(issue, pr, args.includes("--replay"));
const journal = recorded?.attempts || args.includes("--routed") ? recorded : null;
const runs = journal
  ? journal.rows.map(taskRun)
  : transcripts(projectsRoot())
      .map((file) => ({ file, tag: tagOf(file) }))
      .filter(
        ({ tag }) => tag !== null && (tag.pr === pr || (issue !== null && tag.issue === issue)),
      )
      // why: a replay (stage=replay, review-replay.sh) re-reviews a frozen snapshot of a merged PR;
      // it must never count as that PR's delivery work. --replay reports the replays alone.
      .filter(({ tag }) => (tag.stage === "replay") === args.includes("--replay"))
      .map(({ file, tag }) => run(file, tag))
      .sort((a, b) => Date.parse(a.startedAt ?? "") - Date.parse(b.startedAt ?? ""));
const findings = findingsFile === null ? null : normalised(findingsFile);

const total = (values) =>
  values.length === 0 || values.some((v) => v === null)
    ? null
    : Math.round(values.reduce((a, b) => a + b, 0) * 1e4) / 1e4;
const totals = {
  runs: runs.length,
  costUsd: total(runs.map((r) => r.costUsd)),
  estimatedUsd: total(runs.map((r) => r.estimatedUsd ?? null)),
  seconds: total(runs.map((r) => r.seconds)),
  tokens: Object.fromEntries(
    ["input", "output", "cacheRead", "cacheWrite"].map((k) => [
      k,
      total(runs.map((r) => r.tokens[k])),
    ]),
  ),
};

if (args.includes("--json")) {
  console.log(
    JSON.stringify(
      {
        pr: Number(pr),
        runs,
        totals,
        findings,
        weightedTokens: journal?.tokens,
        coverage: journal?.coverage,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const show = (value) => (value === null ? "unknown" : String(value));
console.log(
  `Runs: ${totals.runs}. Cost USD: ${show(totals.costUsd)}. Agent seconds: ${show(totals.seconds)}.`,
);
if (journal)
  console.log(
    `T3 attempts: ${journal.attempts}, unconfirmed models: ${journal.unconfirmedModels}, weighted tokens=${journal.tokens === null ? "unknown" : (journal.tokens / 1e6).toFixed(6) + "M"}`,
  );
console.log(
  `Tokens input ${show(totals.tokens.input)}, output ${show(totals.tokens.output)}, cache read ${show(totals.tokens.cacheRead)}, cache write ${show(totals.tokens.cacheWrite)}.`,
);
for (const r of runs) {
  const where = [r.stage, r.round, r.role, r.lens].filter((v) => v !== "-").join(" ");
  console.log(`- ${where}: ${r.models.join("+")} ${show(r.seconds)} s $${show(r.costUsd)}`);
}
if (findings !== null) {
  const count = (key) =>
    JSON.stringify(
      Object.fromEntries(
        [...new Set(findings.map((f) => f[key]))]
          .sort()
          .map((v) => [v, findings.filter((f) => f[key] === v).length]),
      ),
    );
  console.log(`Finding outcomes: ${count("outcome")}. Classes: ${count("class")}.`);
}

function stageOf(row) {
  return row.replay ? "replay" : row.review ? "review" : row.stage;
}

function taskRun(row) {
  const { units, source, counts } = row.usage ?? {};
  return {
    id: row.id,
    review: row.review,
    taskId: row.taskId,
    pr: String(row.pr ?? "-"),
    issue: String(row.issue),
    head: row.head,
    base: row.base,
    stage: stageOf(row),
    role: row.worker?.replace(/-reviewer$/, "") ?? row.stage,
    round: row.round ?? "-",
    lens: row.lens ?? "-",
    models: [row.executedModel ?? `${row.target.model} (requested)`],
    seconds: row.elapsedMs === null ? null : row.elapsedMs / 1000,
    costUsd: row.cost,
    estimatedUsd: row.estimatedUsd,
    units,
    source,
    tokens: counts ?? { input: null, output: null, cacheRead: null, cacheWrite: null },
    weightedTokens: row.tokens,
    profile: row.profile,
    outcome: row.outcome,
    startedAt: new Date(row.started).toISOString(),
    finishedAt: row.ended ? new Date(row.ended).toISOString() : null,
  };
}

function run(file, tag) {
  const { messages, startedAt, finishedAt } = read(file);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const models = new Set();
  let cost = messages.size ? 0 : null;
  for (const { model, usage } of messages.values()) {
    models.add(model);
    const counts = countsOf(usage);
    tokens.input += counts[0];
    tokens.output += counts[1];
    tokens.cacheRead += counts[2];
    tokens.cacheWrite += counts[3] + counts[4];
    cost = cost === null ? null : priced(model, counts, cost);
  }
  const seconds =
    startedAt === null ? null : Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000);
  return {
    file,
    ...tag,
    models: [...models],
    startedAt,
    finishedAt,
    seconds,
    tokens: messages.size
      ? tokens
      : { input: null, output: null, cacheRead: null, cacheWrite: null },
    costUsd: cost === null ? null : Math.round(cost * 1e4) / 1e4,
  };
}

function read(file) {
  const records = readFileSync(file, "utf8").split("\n").map(parsed).filter(Boolean);
  const stamps = records.map((r) => r.timestamp).filter((t) => typeof t === "string");
  const messages = new Map();
  for (const { message } of records.filter((r) => r.type === "assistant")) {
    if (message?.usage && message.id) messages.set(message.id, message);
  }
  return { messages, startedAt: stamps[0] ?? null, finishedAt: stamps.at(-1) ?? null };
}

// why: PRICES lists its rates in this order: input, output, cache read, 5-minute, 1-hour write.
function countsOf(usage) {
  const split = usage.cache_creation;
  return [
    usage.input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
    split ? (split.ephemeral_5m_input_tokens ?? 0) : (usage.cache_creation_input_tokens ?? 0),
    split ? (split.ephemeral_1h_input_tokens ?? 0) : 0,
  ];
}

function priced(model, counts, sofar) {
  const value = estimate(model, counts);
  return value === null ? null : sofar + value;
}

function normalised(path) {
  const text = readFileSync(path, "utf8");
  const file = JSON.parse(text);
  const list = checked(file);
  const rules = ruleFiles();
  let changed = false;
  for (const f of list) {
    const { class: name, detail } = classOf(f, rules);
    if (name === f.class) continue;
    changed = true;
    f.class = name;
    if (detail !== undefined) f.detail = f.detail === undefined ? detail : `${detail}; ${f.detail}`;
  }
  if (changed) writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  return list;
}

function ruleFiles() {
  const dir = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "docs/internal/agent-rules",
  );
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.slice(0, -3));
  } catch {
    return [];
  }
}

function classOf(finding, rules) {
  const text = finding.class.trim().replace(/\s+/g, " ");
  const lower = text.toLowerCase();
  // why: the longest name first, so no rule file is read as the start of another's name.
  const rule = [...rules]
    .sort((x, y) => y.length - x.length)
    .find((name) => lower.startsWith(name) && !/^[\w.-]/.test(lower.slice(name.length)));
  if (rule === undefined) return { class: text };
  const rest = text.slice(rule.length);
  const numbered = /^(?: rule)? ?#? ?(\d+)(?!\d)(.*)$/i.exec(rest);
  if (numbered !== null) {
    const detail = numbered[2].replace(/^[\s:;,.()/-]+/, "").trim();
    return { class: `${rule} ${Number(numbered[1])}`, ...(detail === "" ? {} : { detail }) };
  }
  // why: a rule file's name then plain words ("documentation contradicts code") is the general rule in the lens's own words.
  if (/^ (?!rule\b)[a-z]/i.test(rest)) return { class: text };
  throw new Error(
    `finding ${finding.id} has class "${finding.class}", which names the rule file ${rule} and no rule number. Accepted: "${rule} <n>", "${rule} <n>: <detail>" (as in "testing 3: error path"), or the general rule in at most 8 words that do not start with "${rule}:"`,
  );
}

function checked(file) {
  const list = file.findings;
  if (!Array.isArray(list)) throw new Error("findings must be an array");
  const ids = new Set();
  for (const f of list) {
    if (typeof f.id !== "string" || ids.has(f.id)) throw new Error("finding IDs must be unique");
    ids.add(f.id);
    checkFinding(f, list);
  }
  return list;
}

function checkFinding(f, list) {
  const missing = ["role", "class", "path"].find((k) => typeof f[k] !== "string" || f[k] === "");
  if (missing !== undefined) throw new Error(`finding ${f.id} has no ${missing}`);
  if (!OUTCOMES.includes(f.outcome)) throw new Error(`finding ${f.id} has an invalid outcome`);
  if (f.round !== undefined && !ROUNDS.includes(String(f.round))) {
    throw new Error(`finding ${f.id} has an invalid round (1, 2 or fix-check)`);
  }
  const canonical = list.some((x) => x.id === f.canonicalId && x.outcome !== "duplicate");
  if (f.outcome === "duplicate" && !canonical) {
    throw new Error(`duplicate ${f.id} must name a canonical finding`);
  }
}
