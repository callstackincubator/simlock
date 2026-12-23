import type { DriverCatalogEntry } from "../../driver-api/index.js";
import { mergeTagOnlyRuntimes } from "../../shared/tag-only/index.js";

function union<T>(lists: readonly (readonly T[])[]): T[] {
  return [...new Set(lists.flat())];
}

function unionByKey<T>(
  records: readonly (Readonly<Record<string, T>> | undefined)[],
  join: (kept: T, added: T) => T,
): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const record of records) {
    for (const [key, value] of Object.entries(record ?? {})) {
      merged[key] = key in merged ? join(merged[key]!, value) : value;
    }
  }
  return merged;
}

/** why: ADR 0102 §3: the platform's one entry is every running backend's in union, the first backend's answer first; a model's runtimes join across the backends that have it. */
export function mergeBackendCatalogs(entries: readonly DriverCatalogEntry[]): DriverCatalogEntry {
  // why: ADR 0131 I4: one backend's entry is returned as it is, so a field the merge does not join (`slimCategories`) is never rebuilt away.
  if (entries.length === 1) return entries[0]!;
  const images = entries.flatMap((entry) => entry.images ?? []);
  const customModels = union(entries.map((entry) => entry.customModels ?? []));
  const modelDetails = unionByKey(
    entries.map((entry) => entry.modelDetails),
    (kept) => kept,
  );
  const tagOnlyRuntimes = mergeTagOnlyRuntimes(entries);
  const slimCategories = union(entries.map((entry) => entry.slimCategories ?? []));
  return {
    defaultRuntime: entries.find((entry) => entry.defaultRuntime !== undefined)?.defaultRuntime,
    ...(images.length === 0 ? {} : { images }),
    ...(customModels.length === 0 ? {} : { customModels }),
    ...(Object.keys(modelDetails).length === 0 ? {} : { modelDetails }),
    modelAliases: unionByKey(
      entries.map((entry) => entry.modelAliases),
      (kept, added) => union([kept, added]),
    ),
    modelClasses: unionByKey(
      entries.map((entry) => entry.modelClasses),
      (kept) => kept,
    ),
    modelRuntimes: unionByKey(
      entries.map((entry) => entry.modelRuntimes),
      (kept, added) => union([kept, added]),
    ),
    models: union(entries.map((entry) => entry.models)),
    runtimes: union(entries.map((entry) => entry.runtimes)),
    ...(slimCategories.length === 0 ? {} : { slimCategories }),
    ...(tagOnlyRuntimes === undefined ? {} : { tagOnlyRuntimes }),
  };
}

/** why: ADR 0084 §3: the entry of a platform none of whose virtual backends runs; the platform stays in the catalog so a phone request still routes. */
export const PHONES_ONLY_CATALOG: DriverCatalogEntry = {
  defaultRuntime: undefined,
  modelAliases: {},
  modelClasses: {},
  modelRuntimes: {},
  models: [],
  runtimes: [],
  virtualDevices: false,
};
