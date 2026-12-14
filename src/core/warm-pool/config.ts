import { parseOsConstraint } from "../../contract/grammar/index.js";
import { WARM_POOL_NAME_MAX, WARM_POOL_TARGETS_MAX } from "../../contract/index.js";
import type { SystemStats } from "../../ports/stats/index.js";
import {
  booleanValue,
  invalidValue,
  nonEmptyString,
  nonNegativeInteger,
  nonNegativeNumber,
  objectValidator,
  positiveInteger,
  requireObject,
  stringUnion,
  type Validator,
} from "../../shared/validation/index.js";

export interface WarmTarget {
  readonly platform: "ios" | "android";
  readonly model: string;
  readonly osVersion?: string;
  readonly mode?: "slim" | "full";
  readonly count: number;
}

/** why: the lease count that learns a baseline kind when `warmPool.baselineLearnAfter` is not set. */
export const DEFAULT_BASELINE_LEARN_AFTER = 3;

/** why: one round minute covers the lessee's install and first app start after a grant, when `warmPool.refillDelayMs` is not set. */
const DEFAULT_REFILL_DELAY_MS = 60_000;

export interface WarmPoolConfig {
  readonly enabled: boolean;
  readonly reserveRunning: { readonly ios: number; readonly android: number };
  readonly targets: readonly WarmTarget[];
  /** why: `false` keeps only `targets` warm, not the kinds the pool learns from leases. */
  readonly learn?: boolean;
  /** why: a baseline kind is learned on its Nth lease within 24 hours; plain kinds on their first. */
  readonly baselineLearnAfter?: number;
  /** why: the most boots and creations in flight at once: the pool's own, for waiters and targets, and each waiting request's own. */
  readonly maxConcurrentBoots: number;
  /** why: the wait after a simulator or emulator grant before the pool refills; `0` refills at once. */
  readonly refillDelayMs: number;
}

export function defaultWarmPoolConfig(systemStats: SystemStats): WarmPoolConfig {
  return {
    baselineLearnAfter: DEFAULT_BASELINE_LEARN_AFTER,
    enabled: false,
    learn: true,
    maxConcurrentBoots: Math.max(1, Math.floor(systemStats.cpuCount() / 4)),
    refillDelayMs: DEFAULT_REFILL_DELAY_MS,
    reserveRunning: { android: 0, ios: 0 },
    targets: [],
  };
}

function boundedName(value: unknown, path: string): string {
  const text = nonEmptyString(value, path);
  if (text.length > WARM_POOL_NAME_MAX) {
    throw invalidValue(path, `a string of at most ${WARM_POOL_NAME_MAX} characters`);
  }
  return text;
}

const targetPlatform = stringUnion(["ios", "android"] as const);
const targetMode = stringUnion(["slim", "full"] as const);

const TARGET_VALIDATORS: Readonly<Record<keyof WarmTarget, Validator>> = {
  count: positiveInteger,
  mode: targetMode,
  model: boundedName,
  osVersion: (value, path) => {
    const text = boundedName(value, path);
    if (!parseOsConstraint(text).ok) throw invalidValue(path, "an OS version or an OS range");
    return text;
  },
  platform: targetPlatform,
};

const REQUIRED_TARGET_KEYS: readonly string[] = ["platform", "model", "count"];

/**
 * why: One target. Unlike the rest of the config an unknown key is an error, not a warning: a target
 * that names a class would otherwise load as something the operator did not write.
 */
const targetValidator: Validator = (value, path, warn) => {
  const object = requireObject(value, path);
  for (const key of Object.keys(object)) {
    if (!Object.hasOwn(TARGET_VALIDATORS, key)) {
      throw invalidValue(`${path}.${key}`, "a known target key");
    }
  }
  const result: Record<string, unknown> = {};
  for (const [key, validate] of Object.entries(TARGET_VALIDATORS)) {
    if (Object.hasOwn(object, key) || REQUIRED_TARGET_KEYS.includes(key)) {
      result[key] = validate(object[key], `${path}.${key}`, warn);
    }
  }
  return result;
};

const targetsValidator: Validator = (value, path, warn) => {
  if (!Array.isArray(value)) throw invalidValue(path, "an array of targets");
  if (value.length > WARM_POOL_TARGETS_MAX) {
    throw invalidValue(path, `an array of at most ${WARM_POOL_TARGETS_MAX} targets`);
  }
  return value.map((target: unknown, index) => targetValidator(target, `${path}[${index}]`, warn));
};

export const warmPoolConfigValidator: Readonly<Record<keyof WarmPoolConfig, Validator>> = {
  baselineLearnAfter: positiveInteger,
  enabled: booleanValue,
  learn: booleanValue,
  maxConcurrentBoots: positiveInteger,
  refillDelayMs: nonNegativeNumber,
  reserveRunning: objectValidator({ android: nonNegativeInteger, ios: nonNegativeInteger }),
  targets: targetsValidator,
};
