import { asRecord } from "../shared/selectors.js";

// why: these four name folders and files on the worker, which a lease holder on another machine can neither open nor should learn the worker's user and layout from.
const WORKER_PATH_KEYS = ["eventLogPath", "requestLogPath", "runnerLogPath", "sessionStateDir"];

function dropPaths(record: Record<string, unknown> | undefined): void {
  if (record === undefined) return;
  for (const key of WORKER_PATH_KEYS) delete record[key];
  const results = record["results"];
  if (Array.isArray(results))
    for (const step of results) dropPaths(asRecord(asRecord(step)?.["data"]));
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function withoutKeys(line: string): string {
  if (!WORKER_PATH_KEYS.some((key) => line.includes(key))) return line;
  const parsed = parseLine(line);
  const top = asRecord(parsed);
  const reply = top?.["type"] === "response" ? asRecord(top["response"]) : top;
  const data = asRecord(asRecord(reply?.["result"])?.["data"]);
  if (data === undefined) return line;
  dropPaths(data);
  const results = data["results"];
  if (Array.isArray(results))
    for (const step of results) dropPaths(asRecord(asRecord(step)?.["data"]));
  return JSON.stringify(parsed);
}

// why: a progress line must reach the CLI as soon as agent-device sends it, so lines are cut as they complete and a partial one is held only until its newline.
function lineRewriter(): TransformStream<string, string> {
  let held = "";
  return new TransformStream<string, string>({
    flush(controller) {
      if (held !== "") controller.enqueue(withoutKeys(held));
    },
    transform(chunk, controller) {
      held += chunk;
      let end = held.indexOf("\n");
      while (end >= 0) {
        controller.enqueue(`${withoutKeys(held.slice(0, end))}\n`);
        held = held.slice(end + 1);
        end = held.indexOf("\n");
      }
    },
  });
}

export function withoutWorkerPaths(response: Response): Response {
  if (response.body === null) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const body = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(lineRewriter())
    .pipeThrough(new TextEncoderStream());
  return new Response(body, { headers, status: response.status });
}
