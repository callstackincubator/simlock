import { FRONT_PREFIX } from "./paths.js";
import { readReleaseScope } from "./release-scope.js";

const MAX_RPC_BODY_BYTES = 1024 * 1024;
const LEASE_ID = /^[0-9a-f]{32}$/;

export function isRpcCall(request: Request): boolean {
  return request.method === "POST" && new URL(request.url).pathname === `${FRONT_PREFIX}/rpc`;
}

export function leaseIdOf(value: unknown): string | undefined {
  return typeof value === "string" && LEASE_ID.test(value) ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type RpcRead =
  | {
      readonly kind: "request";
      readonly text: string;
      readonly body: Record<string, unknown>;
      readonly id: unknown;
      readonly method: string;
      readonly params: Record<string, unknown>;
    }
  | { readonly kind: "too-large" }
  | { readonly kind: "malformed" };

export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
): Promise<string | undefined> {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RPC_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readRpcBody(request: Request): Promise<RpcRead> {
  const text = await readBounded(request.body);
  if (text === undefined) return { kind: "too-large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "malformed" };
  }
  const body = record(parsed);
  if (body === undefined || typeof body["method"] !== "string") return { kind: "malformed" };
  return {
    body,
    id: body["id"] ?? null,
    kind: "request",
    method: body["method"],
    params: record(body["params"]) ?? {},
    text,
  };
}

export type CallClass = "allocate" | "heartbeat" | "release" | "wrapped-lease" | "command";

const METHOD_SPELLING = /^agent[_-]device\./;
const LEASE_METHOD = /^agent[_-]device\.lease\.(allocate|heartbeat|release)$/;
const COMMAND_METHOD = /^agent[_-]device\.command$/;
const WRAPPED_LEASE = /^lease_(allocate|heartbeat|release)$/;

export function methodName(method: string): string | undefined {
  return METHOD_SPELLING.test(method) ? method.replace(METHOD_SPELLING, "") : undefined;
}

export function classifyCall(method: string, params: Record<string, unknown>): CallClass {
  const lease = LEASE_METHOD.exec(method)?.[1];
  if (lease !== undefined) return lease as "allocate" | "heartbeat" | "release";
  if (COMMAND_METHOD.test(method)) {
    const command = params["command"];
    if (typeof command === "string" && WRAPPED_LEASE.test(command)) return "wrapped-lease";
  }
  return "command";
}

export interface LeaseCallFields {
  readonly leaseId: unknown;
  readonly ttlMs: unknown;
  readonly platform: unknown;
  readonly target: unknown;
  readonly device: unknown;
  readonly udid: unknown;
  readonly serial: unknown;
  readonly deviceKey: unknown;
  readonly imageTag: unknown;
  readonly osVersion: unknown;
  readonly deviceBaseline: unknown;
  readonly deviceMode: unknown;
  readonly deviceExcept: unknown;
  readonly deviceNeeds: unknown;
}

export function leaseCallFields(params: Record<string, unknown>): LeaseCallFields {
  return {
    device: params["device"],
    deviceBaseline: params["deviceBaseline"],
    deviceKey: params["deviceKey"],
    deviceExcept: params["deviceExcept"],
    deviceNeeds: params["deviceNeeds"],
    deviceMode: params["deviceMode"],
    imageTag: params["imageTag"],
    leaseId: params["leaseId"],
    osVersion: params["osVersion"],
    platform: params["platform"],
    serial: params["serial"],
    target: params["target"],
    ttlMs: params["ttlMs"],
    udid: params["udid"],
  };
}

// why: the codes agent-device answers for a lease it no longer holds.
export const LEASE_GONE = new Set(["LEASE_NOT_FOUND", "LEASE_EXPIRED", "LEASE_REVOKED"]);

export function commandLeaseId(params: unknown): string | undefined {
  const fields = record(params);
  const meta = record(fields?.["meta"]);
  const flags = record(fields?.["flags"]);
  return leaseIdOf(meta?.["leaseId"] ?? flags?.["leaseId"]);
}

// why: agent-device answers `{ ok, data: { lease, device, provider } }`, so the lease and the device are one level down from `result`.
export function replyData(result: Record<string, unknown>): Record<string, unknown> | undefined {
  return record(result["data"]);
}

export type ReplyReading =
  | { readonly kind: "success"; readonly result: Record<string, unknown> }
  | {
      readonly kind: "error";
      readonly code: string | undefined;
      readonly reason: string | undefined;
    }
  | { readonly kind: "unusable" };

// why: the CLI without `--json` asks for progress (`meta.requestProgress`), and agent-device then answers HTTP 200 with one JSON frame per line, the JSON-RPC answer being the `response` of the last `type: "response"` frame (agent-device 0.22.4's `c901.js`), so the answer is cut out of the stream before it is read.
export function responseFrameText(text: string): string {
  for (const line of text.split("\n").reverse()) {
    let frame: Record<string, unknown> | undefined;
    try {
      frame = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (frame?.["type"] === "response" && frame["response"] !== undefined) {
      return JSON.stringify(frame["response"]);
    }
  }
  return text;
}

// why: an allocate counts as a success only when its release scope passes, so the front and the host never disagree on whether it went through.
export function readReply(text: string, call?: CallClass): ReplyReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unusable" };
  }
  const body = record(parsed);
  if (body === undefined || body["jsonrpc"] !== "2.0") return { kind: "unusable" };
  const error = record(body["error"]);
  if (error !== undefined) {
    const data = record(error["data"]);
    const code = data?.["code"];
    const reason = record(data?.["details"])?.["reason"];
    return {
      code: typeof code === "string" ? code : undefined,
      kind: "error",
      reason: typeof reason === "string" ? reason : undefined,
    };
  }
  const result = record(body["result"]);
  if (result !== undefined && result["ok"] === true && body["error"] === undefined) {
    if (call === "allocate" && readReleaseScope(replyData(result)?.["lease"]) === undefined) {
      return { kind: "unusable" };
    }
    return { kind: "success", result };
  }
  return { kind: "unusable" };
}

// why: a release is over for the front when agent-device answers `released` true or false (restarted, or let its lease lapse) or says the lease is gone; any other reply says nothing of the lease, so it stays (S4, B12).
export function releaseSettled(reading: ReplyReading): boolean {
  if (reading.kind === "success") {
    return typeof replyData(reading.result)?.["released"] === "boolean";
  }
  return leaseGoneReason(reading) !== undefined;
}

export function leaseGoneReason(reading: ReplyReading): string | undefined {
  return reading.kind === "error" &&
    reading.code === "UNAUTHORIZED" &&
    reading.reason !== undefined &&
    LEASE_GONE.has(reading.reason)
    ? reading.reason
    : undefined;
}
