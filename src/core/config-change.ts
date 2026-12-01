import { isPlain } from "./settings-rows.js";

export interface ConfigChange {
  readonly set: Readonly<Record<string, unknown>>;
  readonly unset: readonly string[];
}

function parentOf(root: Record<string, unknown>, segments: readonly string[], make: boolean) {
  let target = root;
  for (const segment of segments.slice(0, -1)) {
    const next = Object.hasOwn(target, segment) ? target[segment] : undefined;
    if (!isPlain(next)) {
      if (!make) return undefined;
      target[segment] = {};
    }
    target = target[segment] as Record<string, unknown>;
  }
  return target;
}

/** why: ADR 0099 §1: a change is made on a copy of the parsed file; a missing parent is made for a set and left alone for an unset, and only own properties are read, so `__proto__` inherits nothing. */
export function applyConfigChange(file: unknown, change: ConfigChange): Record<string, unknown> {
  const copy = structuredClone(isPlain(file) ? file : {});
  for (const [key, value] of Object.entries(change.set)) {
    const segments = key.split(".");
    const parent = parentOf(copy, segments, true);
    if (parent !== undefined) parent[segments.at(-1) as string] = value;
  }
  for (const key of change.unset) {
    const segments = key.split(".");
    const parent = parentOf(copy, segments, false);
    if (parent !== undefined) delete parent[segments.at(-1) as string];
  }
  return copy;
}
