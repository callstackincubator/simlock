import type { z } from "zod";

import { configSchema, SETTINGS_ROWS_MAX, type SettingsRow } from "../../contract/index.js";
import { GATEWAY_CONFIG_KEYS, WORKER_ONLY_GATEWAY_KEYS } from "./config-role-checks.js";
import type { DaemonMode, ModuleConfigEntry } from "./config-types.js";

/** why: the keys ADR 0099 §3 marks `live`, so a row says `apply: "live"`; a saved value reaches the readers through `createLiveSettings` with no restart. */
export const LIVE_SETTING_KEYS: readonly string[] = [
  "idle.shutdownAfterMs",
  "idle.deleteAfterMs",
  "diskPressure.freeBytesThreshold",
];

/** why: the keys `redactConfig` masks; a row says only whether one is set (ADR 0099 §4). */
export const SECRET_SETTING_KEYS: readonly string[] = [
  "gateway.token",
  "gateway.headers",
  "gateway.alerts.destinations",
];

/** why: what a machine runs is said on that machine alone (ADR 0099 §5, ADR 0147 §6), so no call from elsewhere changes these; each has the words that say why. */
export const MACHINE_ONLY_SETTINGS: Readonly<Record<string, string>> = {
  "gateway.admission.command": "names a program the daemon runs",
  "lease.admission.command": "names a program the daemon runs",
  "capabilities.agent-device.command": "names a program the daemon runs",
  "update.verify": "says whether an update checks who built the release",
};

type Plain = Readonly<Record<string, unknown>>;

export interface SettingsRowsInput {
  /** why: what `config.get` answers, unmasked. */
  readonly running: Plain;
  /** why: the file as the daemon would load it now; `undefined` when it does not load. */
  readonly saved: Plain | undefined;
  /** why: what a removal of the key would give; `undefined` when there is none. */
  readonly defaults: (key: string) => unknown;
  /** why: the file's own JSON, `{}` when there is none. */
  readonly file: unknown;
  readonly role: DaemonMode;
  readonly modules: readonly Pick<ModuleConfigEntry, "name" | "gatewayKeys">[];
}

interface Candidate {
  readonly key: string;
  readonly kind: SettingsRow["kind"];
  readonly values?: readonly string[];
}

const SECTIONS_FROM_VALUES = ["drivers", "capabilities"];
const SCHEMA_SKIPPED = ["mode", ...SECTIONS_FROM_VALUES];
const ONE_ROW_OBJECTS = ["http.proxyAuth"];

export function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function valueAt(source: unknown, path: readonly string[]): unknown {
  let current = source;
  for (const part of path) {
    if (!isPlain(current)) return undefined;
    current = current[part];
  }
  return current;
}

// why: a record (gateway.headers) keeps the order the file wrote, so the compare ignores object key order.
function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlain(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isSet(value: unknown): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlain(value)) return Object.keys(value).length > 0;
  return true;
}

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (current.def.type === "optional")
    current = (current as z.ZodOptional).unwrap() as z.ZodType;
  return current;
}

function leafCandidate(key: string, inner: z.ZodType): Candidate {
  switch (inner.def.type) {
    case "enum":
      return { key, kind: "enum", values: (inner as z.ZodEnum).options as string[] };
    case "boolean":
    case "number":
    case "string":
      return { key, kind: inner.def.type };
    default:
      return { key, kind: "json" };
  }
}

function schemaCandidates(
  schema: z.ZodType,
  path: readonly string[],
  into: Candidate[],
  skipped: readonly string[],
): void {
  const key = path.join(".");
  const inner = unwrap(schema);
  if (inner.def.type !== "object" || ONE_ROW_OBJECTS.includes(key)) {
    into.push(leafCandidate(key, inner));
    return;
  }
  for (const [name, field] of Object.entries((inner as z.ZodObject).shape)) {
    if (path.length === 0 && skipped.includes(name)) continue;
    schemaCandidates(field as z.ZodType, [...path, name], into, skipped);
  }
}

function valueCandidates(
  path: readonly string[],
  running: unknown,
  saved: unknown,
  into: Candidate[],
): void {
  const names = new Set([
    ...(isPlain(running) ? Object.keys(running) : []),
    ...(isPlain(saved) ? Object.keys(saved) : []),
  ]);
  for (const name of [...names].sort()) {
    const runningValue = isPlain(running) ? running[name] : undefined;
    const savedValue = isPlain(saved) ? saved[name] : undefined;
    if (isPlain(runningValue) || isPlain(savedValue)) {
      valueCandidates([...path, name], runningValue, savedValue, into);
    } else {
      into.push({ key: [...path, name].join("."), kind: valueKind(runningValue ?? savedValue) });
    }
  }
}

function valueKind(value: unknown): Candidate["kind"] {
  const kind = typeof value;
  return kind === "string" || kind === "number" || kind === "boolean" ? kind : "json";
}

function withoutKeys(value: unknown, names: readonly string[]): Plain | undefined {
  return isPlain(value)
    ? Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)))
    : undefined;
}

function allCandidates(input: SettingsRowsInput): Candidate[] {
  const candidates: Candidate[] = [];
  schemaCandidates(configSchema, [], candidates, SCHEMA_SKIPPED);
  const extras: Candidate[] = [];
  for (const section of SECTIONS_FROM_VALUES) {
    valueCandidates([section], input.running[section], input.saved?.[section], extras);
  }
  for (const platform of ["ios", "android"] as const) {
    const named = Object.keys((unwrap(configSchema.shape[platform]) as z.ZodObject).shape);
    valueCandidates(
      [platform],
      withoutKeys(input.running[platform], named),
      withoutKeys(input.saved?.[platform], named),
      extras,
    );
  }
  return [...candidates, ...extras.sort((left, right) => (left.key < right.key ? -1 : 1))];
}

/** why: ADR 0129: a gateway reads `gateway.admission`, never the worker's own `lease.admission`. */
const WORKER_ONLY_KEYS: Readonly<Record<string, readonly string[]>> = {
  gateway: WORKER_ONLY_GATEWAY_KEYS,
  lease: ["admission"],
};

function gatewayReads(key: string, modules: SettingsRowsInput["modules"]): boolean {
  const [section, name, field] = key.split(".");
  if (section === undefined || !GATEWAY_CONFIG_KEYS.includes(section)) return false;
  if (section !== "capabilities") return !WORKER_ONLY_KEYS[section]?.includes(name ?? "");
  const entry = modules.find((module) => module.name === name);
  return entry !== undefined && (field === "enabled" || entry.gatewayKeys.includes(field ?? ""));
}

function flagsOf(key: string, running: unknown, saved: unknown, input: SettingsRowsInput) {
  return {
    inFile: valueAt(input.file, key.split(".")) !== undefined,
    apply: LIVE_SETTING_KEYS.includes(key) ? ("live" as const) : ("restart" as const),
    machineOnly: Object.hasOwn(MACHINE_ONLY_SETTINGS, key),
    pending: input.saved !== undefined && canonical(running) !== canonical(saved),
  };
}

function rowOf({ key, kind, values }: Candidate, input: SettingsRowsInput): SettingsRow {
  const path = key.split(".");
  const running = valueAt(input.running, path);
  const saved = input.saved === undefined ? undefined : valueAt(input.saved, path);
  const common = {
    key,
    kind,
    ...(values === undefined ? {} : { values: [...values] }),
    ...flagsOf(key, running, saved, input),
  };
  if (SECRET_SETTING_KEYS.includes(key)) {
    return { ...common, secret: true, set: isSet(input.saved === undefined ? running : saved) };
  }
  const fallback = input.defaults(key);
  return {
    ...common,
    secret: false,
    ...(running === undefined ? {} : { running }),
    ...(saved === undefined ? {} : { saved }),
    ...(fallback === undefined ? {} : { default: fallback }),
  };
}

/**
 * why: ADR 0099 §2: one row per setting, from the contract's config shape and, for the sections whose keys a driver or a module owns (ADR 0065), from the values, so no second list of keys is kept.
 */
export function settingsRows(input: SettingsRowsInput): SettingsRow[] {
  return allCandidates(input)
    .filter((candidate) => input.role === "worker" || gatewayReads(candidate.key, input.modules))
    .slice(0, SETTINGS_ROWS_MAX)
    .map((candidate) => rowOf(candidate, input));
}
