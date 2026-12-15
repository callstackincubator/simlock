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
// (Measured on Antigravity CLI 1.5.31.)
import fs from "node:fs";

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
