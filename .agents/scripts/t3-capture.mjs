#!/usr/bin/env node
// PostToolUse for T3. Capture catalogs and completed bound task replies privately.
// Bind a launch or a continued worker only when its clientRequestId and prompt match the journal,
// and a correction (`<attempt>-correction`) only to the attempt whose report was refused.
// Without a hook, pipe the original tool response to t3-capture.mjs caps or result.
// Prints the file for --caps or --result. Never launches, polls or advances a delivery.
import { mkdirSync, readFileSync } from "node:fs";
import { option } from "./cli-args.mjs";
import { join } from "node:path";
import {
  attempt,
  attemptId,
  bind,
  bindCorrection,
  directory,
  once,
  ownerOf,
  revision,
} from "./journal.mjs";

function unwrap(value) {
  if (typeof value === "string") return unwrap(JSON.parse(value));
  if (value?.structuredContent) return value.structuredContent;
  if (typeof value?.content === "string" && !value.taskId) return unwrap(value.content);
  return unwrapBlocks(value);
}

function unwrapBlocks(value) {
  const blocks = Array.isArray(value) ? value : value?.content;
  if (Array.isArray(blocks) && blocks.length === 1 && blocks[0]?.type === "text")
    return JSON.parse(blocks[0].text);
  return value;
}

function capture(flag, value) {
  const dir = join(directory(), "transport");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, revision(value) + ".json");
  once(file, JSON.stringify(value), "conflicting T3 capture");
  return { flag, file };
}

function captureCatalog(value, input) {
  const catalogs = Array.isArray(value) ? value : [value];
  if (!catalogs.length || !catalogs.every((item) => Array.isArray(item?.providers)))
    throw new Error("supply the original capabilities result");
  const environmentId =
    input?.environmentId ?? option("--environment") ?? process.env.SIMLOCK_ENVIRONMENT_ID;
  const tagged = (item) => {
    if (item.environmentId && item.environmentId !== environmentId)
      throw new Error("wrong environment for catalog");
    return { ...item, environmentId };
  };
  return capture(
    "--caps",
    environmentId ? (Array.isArray(value) ? value.map(tagged) : tagged(value)) : value,
  );
}
function store(kind, value, input) {
  if (kind === "caps") return captureCatalog(value, input);
  if (kind === "bind" && input) {
    const id = input.clientRequestId;
    if (attemptId(id)) return bindLaunch(attempt(id), value, input);
    const corrected = /^(.+)-correction$/.exec(id ?? "")?.[1];
    if (!attemptId(corrected)) return null;
    if (attempt(corrected).correction?.threadId !== input.threadId)
      throw new Error("send the correction to the worker that wrote the report");
    return bindCorrection(corrected, value.taskId);
  }
  if (kind !== "result") throw new Error("choose caps or result");
  return captureResult(value, input);
}

function bindLaunch(row, value, input) {
  if (row.promptHash !== revision(input.task ?? input.message))
    throw new Error("launch differs from assignment");
  if (input.threadId && input.threadId !== row.continueThread)
    throw new Error("continue only the worker the action names");
  return bind(row.id, value.taskId);
}

function captureResult(value, input) {
  if (!value?.taskId || (input && input.taskId !== value.taskId))
    throw new Error("supply the matching task_status response");
  const owner = ownerOf(value.taskId);
  if (!owner || value.workState !== "result_available") {
    if (input) return null;
    throw new Error("need a bound task with an available result");
  }
  return { id: owner, ...capture("--result", value) };
}

function post(event) {
  const name = event.tool_name?.split("__").at(-1);
  const kind = {
    orchestrator_capabilities: "caps",
    delegate_task: "bind",
    t3_thread_send: "bind",
    task_status: "result",
  }[name];
  if (!kind || event.tool_response?.isError) return;
  const result = store(kind, unwrap(event.tool_response), event.tool_input);
  if (!result) return;
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: JSON.stringify(result),
      },
    }),
  );
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.hook_event_name === "PostToolUse") post(input);
  else console.log(JSON.stringify(store(process.argv[2], unwrap(input))));
} catch (error) {
  console.error("t3-capture: " + error.message);
  process.exitCode = 1;
}
