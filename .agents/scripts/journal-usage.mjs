// Attach one completed worker's export. For opaque prompts the provider receipt must
// identify the issued attempt, bound task, provider and model. Never infer a charge.
import { revision, completeSum } from "./journal.mjs";
import { measureRecords, records, weighted } from "./usage.mjs";
import { asSent, parsed } from "./transcripts.mjs";
import { estimate } from "./token-prices.mjs";
import { matchesExecutedModel } from "./model-policy.mjs";

function amount(n, integer = false) {
  if (n == null) return null;
  if (
    !Number.isFinite(n) ||
    n < 0 ||
    n > Number.MAX_SAFE_INTEGER ||
    (integer && !Number.isSafeInteger(n))
  )
    throw new Error("invalid usage amount");
  return n;
}

function receiptTokens(t) {
  if (t == null) return { counts: null, tokens: null };
  const counts = Object.fromEntries(
    ["input", "output", "cacheRead", "cacheWrite", "reasoning"].map((key) => [
      key,
      amount(t[key], true),
    ]),
  );
  if (!Object.values(counts).some(Number.isFinite)) throw new Error("missing token counts");
  if (counts.output != null && counts.reasoning > counts.output)
    throw new Error("reasoning is part of output");
  const { input, output, cacheRead, cacheWrite } = counts;
  const tokens = [input, output, cacheRead, cacheWrite].includes(null)
    ? null
    : weighted({
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
      });
  return { counts, tokens };
}

function unitsOf(units) {
  if (units == null) return null;
  if (typeof units !== "object" || Array.isArray(units) || !Object.keys(units).length)
    throw new Error("invalid consumption units");
  for (const [key, n] of Object.entries(units)) {
    if (!/^[a-z][\w.-]{0,47}$/i.test(key) || amount(n) === null)
      throw new Error("invalid consumption units");
  }
  return units;
}

function matchesModel(row, model) {
  const recorded = row.executedModel ?? row.target.model;
  if (model === recorded) return true;
  return (
    row.executedModel != null &&
    matchesExecutedModel(row.target, row.executedModel) &&
    model === row.target.model
  );
}

function matches(row, taskId, data) {
  return (
    taskId &&
    data.taskId === taskId &&
    data.attemptId === row.id &&
    data.providerInstanceId === row.target.providerInstanceId &&
    matchesModel(row, data.model)
  );
}

function receipt(row, taskId, data) {
  if (!matches(row, taskId, data)) throw new Error("usage does not match this bound attempt");
  if (typeof data.source !== "string" || !/^[-\w.]{1,64}$/.test(data.source))
    throw new Error("name the usage source");
  const costUsd = amount(data.costUsd),
    estimatedUsd = amount(data.estimatedUsd),
    units = unitsOf(data.units);
  if (!data.tokens && costUsd === null && estimatedUsd === null && !units)
    throw new Error("empty usage receipt");
  return {
    ...receiptTokens(data.tokens),
    source: data.source,
    costUsd,
    estimatedUsd,
    units,
    turns: amount(data.turns, true),
  };
}

function prompt(item) {
  if (item.type === "user") return item.message?.content ?? item.text;
  if (item.payload?.role === "user") return item.payload.content;
  if ((item.info ?? item).role === "user") return item.parts ?? item.text;
}

const blocksOf = (item) => item.message?.content ?? item.content ?? item.parts;

function activity(items) {
  const opened = new Set(),
    edited = new Set(),
    skills = new Set();
  const seen = { opened, edited, skills };
  for (const item of items) {
    if (item.type === "response_item") noteResponse(item.payload, seen);
    const blocks = blocksOf(item);
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (!["tool_use", "tool"].includes(block.type)) continue;
      const input = block.input ?? block.state?.input ?? {};
      noteTool(block.name ?? block.tool, input, seen);
    }
  }
  return { opened: [...opened], edited: [...edited], skills: [...skills] };
}

function noteResponse(p, seen) {
  if (p?.type === "function_call") noteTool(p.name, parsed(p.arguments) ?? {}, seen);
  if (p?.name === "apply_patch") noteTool(p.name, { patchText: p.input }, seen);
}

function noteTool(name, input, { opened, edited, skills }) {
  const path = input.path ?? input.file_path;
  const skill = input.skill ?? input.id;
  if (name?.toLowerCase() === "skill" && skill) skills.add(skill);
  noteEdits(name, input, path, edited);
  const text = String(input.command ?? input.cmd ?? path ?? "");
  for (const m of text.matchAll(/(?:[\w.-]+\/)*[\w.-]+\.md\b/g)) opened.add(m[0]);
}

function noteEdits(name, input, path, edited) {
  if (["Edit", "Write", "MultiEdit", "edit", "write"].includes(name) && path) edited.add(path);
  for (const match of String(input.patchText ?? "").matchAll(
    /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm,
  ))
    edited.add(match[1]);
}

export function measurement(row, taskId, file) {
  const items = records(file);
  if (items.length === 1 && items[0].attemptId) return { receipt: receipt(row, taskId, items[0]) };
  return { meter: transcriptUsage(row, items) };
}

function listPrice(items, counts, turns) {
  const messages = new Map(
    items.filter((i) => i.message?.usage).map((i) => [i.message.id, i.message]),
  );
  if (messages.size !== turns) return null;
  const models = new Set([...messages.values()].map((m) => m.model));
  if (models.size !== 1) return null;
  const hour = [...messages.values()].reduce(
    (sum, m) => sum + (m.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0),
    0,
  );
  return estimate([...models][0], [
    counts.input,
    counts.output,
    counts.cacheRead,
    counts.cacheWrite - hour,
    hour,
  ]);
}

export function promptTexts(item) {
  const value = prompt(item);
  const texts = Array.isArray(value) ? value.map((block) => block.text) : [value];
  return texts.filter((text) => typeof text === "string").map(asSent);
}

// why: the command and nothing around it, in a call the worker made: a planner's launch of another
// worker, a file it reads and a command's output quote such a line too.
const ENTER = /["'`]node \.agents\/scripts\/worker-role\.mjs enter ([\da-f-]{36})["'`]/;
function entered({ type, payload }) {
  if (type !== "response_item") return undefined;
  if (!["function_call", "custom_tool_call"].includes(payload?.type)) return undefined;
  return ENTER.exec(payload.input ?? payload.arguments ?? "")?.[1];
}

// why: a continued worker's transcript also holds its other attempts, each from its own
// assignment on. The first keeps what came before it, such as an opaque session's opening turn.
function ownItems(row, items, bound) {
  const starts = items.flatMap((item, at) => {
    const id = bound ? entered(item) : undefined;
    if (id) return [{ at, own: id === row.id }];
    const texts = bound ? [] : promptTexts(item).filter((text) => text.startsWith("ledger:"));
    return texts.map((text) => ({ at, own: revision(text) === row.promptHash }));
  });
  const from = starts.findIndex((start) => start.own);
  if (from === -1) return null;
  const next = starts.slice(from).find((start) => !start.own);
  return items.slice(from === 0 ? 0 : starts[from].at, next?.at);
}

export function transcriptUsage(row, all, bound = false) {
  const items = ownItems(row, all, bound);
  if (items === null) throw new Error("use this attempt's child transcript with usage records");
  const { counts, turns } = measureRecords(items);
  if (!turns) throw new Error("use this attempt's child transcript with usage records");
  const costs = items.filter((i) => i.type === "assistant" && i.tokens).map((i) => i.cost);
  const price = costs.length === turns ? completeSum(costs) : listPrice(items, counts, turns);
  return {
    ...receiptTokens(counts),
    turns,
    source: "transcript",
    estimatedUsd: price > 0 ? price : null,
    activity: activity(items),
  };
}
