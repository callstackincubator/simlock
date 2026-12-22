// Shared attempt store on the issuing clone. The JSON row is replaceable; bindings and
// measurements are immutable sidecars. A replay belongs to its own experiment, never a PR total.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { option } from "./cli-args.mjs";

export const revision = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
export const attemptId = (id) =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

let root;
export function directory() {
  root ??=
    option("--state-dir") ??
    resolve(
      execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim(),
      "deliver-step",
    );
  return join(root, "attempts");
}

function pathOf(id) {
  if (!attemptId(id)) throw new Error("use the printed attempt ID");
  return join(directory(), id + ".json");
}

export function save(record) {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const path = pathOf(record.id);
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}
export const attempt = (id) => read(pathOf(id));
// why: a corrected report comes back as a new task on the same attempt, and only it counts then.
export const taskFor = (id) => {
  const file = [".correction", ".task"].map((kind) => pathOf(id) + kind).find(existsSync);
  return file ? readFileSync(file, "utf8") : null;
};

// why: older captures have only a content hash. Recover only an unambiguous original reply.
export function capturedResult(id) {
  const taskId = taskFor(id);
  const dir = join(directory(), "transport");
  if (!taskId || !existsSync(dir)) return null;
  const matches = [];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = join(dir, name);
    const value = read(file);
    if (
      value.taskId === taskId &&
      value.workState === "result_available" &&
      name === revision(value) + ".json"
    )
      matches.push(file);
  }
  return matches.length === 1 ? matches[0] : null;
}

export function once(path, text, reason) {
  try {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (readFileSync(path, "utf8") !== text) throw new Error(reason);
}

const ownerFile = (taskId) => join(directory(), revision(taskId) + ".owner");

export function ownerOf(taskId) {
  const file = ownerFile(taskId);
  if (!existsSync(file)) return null;
  const id = readFileSync(file, "utf8");
  return taskFor(id) === taskId ? id : null;
}

export function bind(id, taskId) {
  if (!taskId || taskId.startsWith("--")) throw new Error("supply the T3 taskId");
  const row = attempt(id);
  if (taskFor(id) && taskFor(id) !== taskId) {
    if (row.correction && row.outcome === "prepared") return bindCorrection(id, taskId);
    throw new Error("attempt already bound");
  }
  once(ownerFile(taskId), id, "task already bound to another attempt");
  once(pathOf(id) + ".task", taskId, "attempt already bound");
  return { id: row.id, taskId };
}

export const corrected = (id) => existsSync(pathOf(id) + ".correction");

// why: one correction per attempt, and only after the planner refused the report and asked for it.
export function bindCorrection(id, taskId) {
  const row = attempt(id);
  if (!row.correction || row.outcome !== "prepared") throw new Error("no correction was asked for");
  once(ownerFile(taskId), id, "task already bound to another attempt");
  once(pathOf(id) + ".correction", taskId, "attempt already corrected once");
  return { id, taskId };
}

const timingsFile = () => join(directory(), "..", "timings.jsonl");

export function recordStep(record) {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  appendFileSync(timingsFile(), JSON.stringify(record) + "\n", { mode: 0o600 });
}

function steps(issue, pr) {
  if (!existsSync(timingsFile())) return [];
  return readFileSync(timingsFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((step) =>
      issue ? String(step.issue) === String(issue) : String(step.pr) === String(pr),
    );
}

export function attach(id, record) {
  const meter = pathOf(id) + ".meter";
  if (existsSync(meter)) mergeUsage(read(meter), record);
  once(pathOf(id) + ".usage", JSON.stringify(record), "usage already attached");
  return record;
}

function combine(a, b) {
  const result = { ...a };
  for (const [key, value] of Object.entries(b ?? {})) {
    if (value == null) continue;
    if (result[key] != null && result[key] !== value) throw new Error(`conflicting usage: ${key}`);
    result[key] = value;
  }
  return result;
}

function mergeUsage(auto, receipt) {
  if (!auto) return receipt;
  if (!receipt) return auto;
  const counts = combine(auto.counts, receipt.counts);
  const tokens = combine({ tokens: auto.tokens }, { tokens: receipt.tokens }).tokens;
  return {
    ...auto,
    ...receipt,
    counts,
    tokens,
    turns: receipt.turns ?? auto.turns,
    estimatedUsd: receipt.estimatedUsd ?? auto.estimatedUsd,
    tokenSource: receipt.tokens == null ? auto.source : receipt.source,
  };
}

function measured({ report, ...row }) {
  const file = pathOf(row.id) + ".usage";
  const meter = pathOf(row.id) + ".meter";
  const measuredUsage = existsSync(meter) ? read(meter) : null;
  const usage = mergeUsage(measuredUsage, existsSync(file) ? read(file) : null);
  const { activity = null, tokens = null, costUsd = null, estimatedUsd = null } = usage ?? {};
  return {
    ...row,
    taskId: taskFor(row.id),
    verdict: report?.verdict ?? null,
    activity,
    elapsedMs: row.ended ? row.ended - row.started : null,
    usage,
    tokens,
    cost: costUsd,
    estimatedUsd,
  };
}

export function meter(row, usage, manual = false) {
  const receipt = pathOf(row.id) + ".usage";
  if (existsSync(receipt)) mergeUsage(usage, read(receipt));
  const file = pathOf(row.id) + ".meter";
  if (existsSync(file)) {
    const previous = read(file);
    if (manual || row.ended) mergeUsage(previous, usage);
    if (previous.turns > usage.turns) return;
  }
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(usage), { mode: 0o600 });
  renameSync(temp, file);
}

export function journal(replay = false) {
  if (!existsSync(directory())) return [];
  return readdirSync(directory())
    .filter((name) => name.endsWith(".json"))
    .map((name) => read(join(directory(), name)))
    .filter((row) => Boolean(row.replay || row.stage === "replay") === replay)
    .sort((a, b) => a.started - b.started);
}

export const completeSum = (values) =>
  values.length && values.every(Number.isFinite) ? values.reduce((sum, v) => sum + v, 0) : null;
export function summarize(rows) {
  const total = (key) => completeSum(rows.map((row) => row[key]));
  const counts = Object.fromEntries(
    ["input", "output", "cacheRead", "cacheWrite", "reasoning"].map((key) => [
      key,
      completeSum(rows.map((row) => row.usage?.counts?.[key])),
    ]),
  );
  const coverage = {
    attempts: rows.length,
    tokens: rows.filter((row) => row.tokens != null).length,
    billed: rows.filter((row) => row.cost != null).length,
    estimated: rows.filter((row) => row.estimatedUsd != null).length,
  };
  return {
    attempts: rows.length,
    coverage,
    counts,
    tokens: total("tokens"),
    cost: total("cost"),
    estimatedUsd: total("estimatedUsd"),
  };
}

export function measuredRows(replay = false, filter = () => true) {
  return journal(replay).filter(filter).map(measured);
}

export function metrics(issue, pr, replay = false) {
  const rows = measuredRows(replay, (row) =>
    issue
      ? String(row.issue) === String(issue) &&
        (!pr || row.pr == null || String(row.pr) === String(pr))
      : String(row.pr) === String(pr),
  );
  const shadow = rows.filter((row) => row.flow === "shadow" && row.stage === "verify");
  return {
    ...summarize(rows),
    rows,
    continued: rows.filter((row) => row.continueThread).length,
    corrected: rows.filter((row) => row.correction).length,
    retired: rows.filter((row) => row.outcome === "retired").length,
    steps: steps(issue, pr),
    unconfirmedModels: rows.filter((row) => row.ended && !row.executedModel).length,
    shadow: summarize(shadow),
    authoritativeTokens: completeSum(
      rows.filter((row) => !shadow.includes(row)).map((row) => row.tokens),
    ),
  };
}

// why: missing usage must not disable a limit on work we can count. Check before new
// launches only, so a budget never strands a pending reply or prevents cancellation.
export function reserve(input) {
  if (input.replay || !input.issue) return save(input);
  const { rows } = metrics(input.issue);
  const known = (key) => rows.reduce((n, row) => n + (row[key] ?? 0), 0);
  const limits = {
    TOKENS: [known("tokens"), 120_000_000],
    HOURS: [known("elapsedMs") / 3600000, 10],
    USD: [known("cost"), 0],
  };
  for (const [unit, [used, fallback]] of Object.entries(limits)) {
    const limit = Number(process.env["SIMLOCK_BUDGET_" + unit] ?? fallback);
    if (!Number.isFinite(limit) || limit < 0) throw new Error("invalid budget: " + unit);
    if (limit && used >= limit)
      throw new Error(
        `issue #${input.issue} budget reached: ${unit} ${used}/${limit}; hand off before another launch`,
      );
  }
  reserveSlot(input, rows.length);
  save(input);
}

// why: lenses start concurrently outside deliver-step's writer lock. Competing
// launches must not both see the last slot as free. An interruption consumes a slot.
function reserveSlot(input, used) {
  const limit = Number(process.env.SIMLOCK_BUDGET_ATTEMPTS ?? 64);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("invalid budget: ATTEMPTS");
  if (!limit) return;
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  for (let n = used; n < limit; n++) {
    try {
      writeFileSync(join(directory(), `${revision(input.issue)}.${n}.slot`), input.id, {
        flag: "wx",
        mode: 0o600,
      });
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error(
    `issue #${input.issue} budget reached: ${limit} attempts; hand off before another launch`,
  );
}
