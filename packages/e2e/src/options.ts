import type { Exec } from "./exec.js";

export interface SetupDevice {
  readonly platform: "ios" | "android";
  readonly deviceId: string;
  readonly leaseId: string;
  readonly app: string | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly exec: Exec;
}

export interface SimlockDevicesOptions {
  url: string;
  token: string;
  platform: "ios" | "android";
  device: string;
  osVersion?: string | undefined;
  imageTag?: string | undefined;
  deviceMode?: "slim" | "full" | undefined;
  deviceBaseline?: string | undefined;
  extraApps?: readonly string[] | undefined;
  ttlMs?: number | undefined;
  queueMs?: number | undefined;
  installConcurrency?: number | undefined;
  runId?: string | undefined;
  setup?: ((device: SetupDevice) => unknown) | undefined;
}

export interface ProviderOptions {
  url: string;
  token: string;
  platform: "ios" | "android";
  device: string;
  osVersion?: string;
  imageTag?: string;
  deviceMode?: "slim" | "full";
  deviceBaseline?: string;
  extraApps: readonly string[];
  ttlMs: number;
  queueMs: number;
  installConcurrency: number;
  runId?: string;
  setup?: (device: SetupDevice) => unknown;
}

const KNOWN = new Set([
  "url",
  "token",
  "platform",
  "device",
  "osVersion",
  "imageTag",
  "deviceMode",
  "deviceBaseline",
  "extraApps",
  "ttlMs",
  "queueMs",
  "installConcurrency",
  "runId",
  "setup",
]);

const DEFAULT_TTL_MS = 180_000;
const DEFAULT_QUEUE_MS = 1_200_000;
const DEFAULT_INSTALL_CONCURRENCY = 3;
const MIN_TTL_MS = 30_000;

function show(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

// why: the refusal quotes the url so the user sees which one it was, but the username and password go; this works on the text, so a url that does not parse is covered too.
function showUrl(value: unknown): string {
  const text = String(value);
  const at = text.lastIndexOf("@");
  if (at === -1) return show(value);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu.exec(text)?.[0] ?? "";
  return show(`${scheme}${text.slice(at + 1)}`);
}

function fail(message: string): never {
  throw new Error(`simlockDevices: ${message}`);
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function checkUrl(value: unknown): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(String(value));
  } catch {
    parsed = undefined;
  }
  if (
    typeof value !== "string" ||
    (parsed?.protocol !== "http:" && parsed?.protocol !== "https:")
  ) {
    fail(`url must be an http(s) URL of the simlock gateway or worker; got ${showUrl(value)}`);
  }
  const url = stripTrailingSlashes(value);
  if (url.endsWith("/v1")) fail(`url must not end in /v1; got ${showUrl(value)}`);
  return url;
}

function checkOptionalString(name: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    fail(`${name} must be a non-empty string; got ${show(value)}`);
  }
  return value;
}

function checkNumber(
  name: string,
  value: unknown,
  fallback: number,
  accepts: (n: number) => boolean,
  rule: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !accepts(value)) {
    fail(`${name} must be ${rule}; got ${show(value)}`);
  }
  return value;
}

function checkRequired(value: unknown, message: string): string {
  if (typeof value !== "string" || value === "") fail(message);
  return value;
}

function checkPlatform(value: unknown): "ios" | "android" {
  if (value !== "ios" && value !== "android") {
    fail(`platform must be "ios" or "android"; got ${show(value)}`);
  }
  return value;
}

function checkDeviceMode(value: unknown): "slim" | "full" | undefined {
  if (value !== undefined && value !== "slim" && value !== "full") {
    fail(`deviceMode must be "slim" or "full"; got ${show(value)}`);
  }
  return value;
}

function checkExtraApps(value: unknown): readonly string[] {
  const apps = value ?? [];
  if (!Array.isArray(apps) || !apps.every((app) => typeof app === "string")) {
    fail("extraApps must be a list of paths");
  }
  return apps;
}

function checkSetup(value: unknown): ProviderOptions["setup"] {
  if (value !== undefined && typeof value !== "function") {
    fail(`setup must be a function; got ${show(value)}`);
  }
  return value as ProviderOptions["setup"];
}

const RUN_ID_RULE = "must be 1 to 128 letters, digits, ., _ or -";
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

function checkRunId(name: string, value: unknown): string {
  if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) {
    fail(`${name} ${RUN_ID_RULE}; got ${show(value)}`);
  }
  return value;
}

// why: the same steps as `simlock lease` (the package imports no simlock code, ADR 0077); a GitHub value that fails the rule is no run id, since the user set none.
function pickRunId(option: unknown): string | undefined {
  if (option !== undefined) return checkRunId("runId", option);
  const fromEnvironment = process.env["SIMLOCK_RUN"];
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return checkRunId("SIMLOCK_RUN", fromEnvironment);
  }
  const { GITHUB_ACTIONS: actions, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  if (actions !== "true" || id === undefined) return undefined;
  const github = `${id}-${attempt === undefined || attempt === "" ? "1" : attempt}`;
  return RUN_ID_PATTERN.test(github) ? github : undefined;
}

export function checkOptions(options: SimlockDevicesOptions): ProviderOptions {
  const given = options as unknown as Record<string, unknown>;
  for (const name of Object.keys(given)) {
    if (!KNOWN.has(name)) fail(`unknown option ${show(name)}`);
  }
  const url = checkUrl(given["url"]);
  const token = checkRequired(given["token"], "token is required (a simlock agent token)");
  const platform = checkPlatform(given["platform"]);
  const device = checkRequired(given["device"], "device is required (a model the farm lists)");
  const deviceMode = checkDeviceMode(given["deviceMode"]);
  const extraApps = checkExtraApps(given["extraApps"]);
  const osVersion = checkOptionalString("osVersion", given["osVersion"]);
  const imageTag = checkOptionalString("imageTag", given["imageTag"]);
  const deviceBaseline = checkOptionalString("deviceBaseline", given["deviceBaseline"]);
  const runId = pickRunId(given["runId"]);
  const setup = checkSetup(given["setup"]);
  return {
    url,
    token,
    platform,
    device,
    ...(osVersion === undefined ? {} : { osVersion }),
    ...(imageTag === undefined ? {} : { imageTag }),
    ...(deviceMode === undefined ? {} : { deviceMode }),
    ...(deviceBaseline === undefined ? {} : { deviceBaseline }),
    ...(runId === undefined ? {} : { runId }),
    ...(setup === undefined ? {} : { setup }),
    extraApps,
    ttlMs: checkNumber(
      "ttlMs",
      given["ttlMs"],
      DEFAULT_TTL_MS,
      (n) => n >= MIN_TTL_MS,
      `a number of at least ${MIN_TTL_MS}`,
    ),
    queueMs: checkNumber(
      "queueMs",
      given["queueMs"],
      DEFAULT_QUEUE_MS,
      (n) => n > 0,
      "a positive number",
    ),
    installConcurrency: checkNumber(
      "installConcurrency",
      given["installConcurrency"],
      DEFAULT_INSTALL_CONCURRENCY,
      (n) => Number.isInteger(n) && n >= 1,
      "a whole number of at least 1",
    ),
  };
}
