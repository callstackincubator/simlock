// An Antigravity conversation as the kit's hooks read it. Antigravity logs one JSON line per
// step in `<conversation>/.system_generated/logs/transcript_full.jsonl`, the path a hook gets as
// `transcriptPath`:
//
//   USER_INPUT, SYSTEM_MESSAGE   `content`: what a person typed, a hook injected, or another
//                                agent sent, the last as `[Message] timestamp=... sender=<its
//                                conversation> priority=... content=<the text>` inside
//                                `<SYSTEM_MESSAGE>` tags. A sub-agent's prompt is the first such
//                                message.
//   PLANNER_RESPONSE             a model call: `content` and `tool_calls: [{ name, args }]`
//   GENERIC                      `content`: a tool's result
//
// A sub-agent's report is no last message of its own: it reaches its parent only as the
// `Message` of a `send_message` call. `sent` lists those, and `claudeRecords` puts the steps in
// the shape of a Claude Code transcript, the prompt first and each `invoke_subagent` call as an
// `Agent` call, which is the shape report-guard.mjs reads a reviewer's run in.
//
// A session is its conversation and those of the sub-agents under it. A conversation is a
// folder named by its id, all in one folder; the one that started a sub-agent holds a record
// of it, `<its folder>/.system_generated/subagents/<the sub-agent's id>.json`, whose
// `subagentDescriptor.typeName` is the sub-agent's type. `agentRecord` finds the record of a
// conversation, and `conversationLogs` the logs of the whole session from the log of any
// conversation in it. A model step holds `model`, `input_tokens` (without the cached part),
// `cache_read_tokens` and `output_tokens`; thinking tokens are in no step.
// (Measured on Antigravity CLI 1.5.31.)
import fs from "node:fs";
import path from "node:path";

const LOG = path.join(".system_generated", "logs", "transcript_full.jsonl");
const DEPTH = 10;

function records(conversations, id) {
  try {
    return fs
      .readdirSync(path.join(conversations, id, ".system_generated", "subagents"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length));
  } catch {
    return [];
  }
}

// why: a sub-agent of a sub-agent may be recorded under either, so `first` is looked in and then
// every other conversation.
export function agentRecord(conversations, id, first) {
  let others = [];
  try {
    others = fs.readdirSync(conversations);
  } catch {}
  for (const parent of [...(first === undefined ? [] : [first]), ...others]) {
    const file = path.join(conversations, parent, ".system_generated", "subagents", `${id}.json`);
    try {
      return { parent, record: JSON.parse(fs.readFileSync(file, "utf8")) };
    } catch {}
  }
  return null;
}

export function conversationLogs(transcriptPath) {
  if (!transcriptPath.endsWith(LOG)) return null;
  const folder = transcriptPath.slice(0, -LOG.length - 1);
  const conversations = path.dirname(folder);
  let root = path.basename(folder);
  // why: Antigravity nests sub-agents ten deep at most.
  for (let depth = 0; depth < DEPTH; depth += 1) {
    const above = agentRecord(conversations, root)?.parent;
    if (above === undefined || above === root) break;
    root = above;
  }
  const ids = [root];
  for (const id of ids) ids.push(...records(conversations, id).filter((c) => !ids.includes(c)));
  const log = (id) => path.join(conversations, id, LOG);
  return { main: log(root), files: ids.map(log) };
}

const WRAPPED = /<SYSTEM_MESSAGE>\n([\s\S]*?)\n<\/SYSTEM_MESSAGE>/;
const FROM_AGENT = /^\[Message\] timestamp=\S+ sender=\S+ priority=\S+ content=/;

export function steps(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const step = JSON.parse(line);
      return step !== null && typeof step === "object" ? [step] : [];
    } catch {
      return [];
    }
  });
}

function calls(step) {
  return Array.isArray(step.tool_calls) ? step.tool_calls : [];
}

export function sent(all) {
  return all
    .flatMap(calls)
    .filter((call) => call.name === "send_message" && typeof call.args?.Message === "string")
    .map((call) => call.args.Message);
}

function said(step) {
  const content = typeof step.content === "string" ? step.content : "";
  return WRAPPED.exec(content)?.[1] ?? content;
}

function toolUse(call) {
  if (call.name !== "invoke_subagent")
    return { type: "tool_use", name: call.name, input: call.args };
  return {
    type: "tool_use",
    name: "Agent",
    input: { subagent_type: call.args?.TypeName, prompt: call.args?.Prompt },
  };
}

export function claudeRecords(all) {
  const at = all.findIndex(
    (step) => step.type !== "PLANNER_RESPONSE" && FROM_AGENT.test(said(step)),
  );
  const ordered = at > 0 ? [all[at], ...all.slice(0, at), ...all.slice(at + 1)] : all;
  return ordered.map((step) => {
    if (step.type !== "PLANNER_RESPONSE") {
      return { type: "user", message: { content: said(step).replace(FROM_AGENT, "") } };
    }
    const text = said(step);
    return {
      type: "assistant",
      message: {
        content: [...(text === "" ? [] : [{ type: "text", text }]), ...calls(step).map(toolUse)],
      },
    };
  });
}
