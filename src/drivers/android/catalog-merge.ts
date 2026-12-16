import type { DriverCatalogEntry } from "../../driver-api/index.js";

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

function ownLevels(
  record: Readonly<Record<string, readonly string[]>> | undefined,
  model: string,
): readonly string[] {
  return (record !== undefined && Object.hasOwn(record, model) ? record[model] : undefined) ?? [];
}

/** why: ADR 0118 §2: a level is tag-only for a model in the merged entry only when every backend that pairs the two lists it as tag-only, since a backend that serves it untagged lets an untagged lease take it. */
function mergeTagOnly(
  entries: readonly DriverCatalogEntry[],
): Record<string, readonly string[]> | undefined {
  const merged: Record<string, string[]> = {};
  for (const entry of entries) {
    for (const [model, levels] of Object.entries(entry.tagOnlyRuntimes ?? {})) {
      const kept = levels.filter((level) =>
        entries.every(
          (other) =>
            !ownLevels(other.modelRuntimes, model).includes(level) ||
            ownLevels(other.tagOnlyRuntimes, model).includes(level),
        ),
      );
      const joined = union([merged[model] ?? [], kept]);
      if (joined.length > 0) merged[model] = joined;
    }
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** why: ADR 0102 §3: the platform's one entry is every running backend's in union, the first backend's answer first; a model's runtimes join across the backends that have it. */
export function mergeBackendCatalogs(entries: readonly DriverCatalogEntry[]): DriverCatalogEntry {
  const images = entries.flatMap((entry) => entry.images ?? []);
  const customModels = union(entries.map((entry) => entry.customModels ?? []));
  const modelDetails = unionByKey(
    entries.map((entry) => entry.modelDetails),
    (kept) => kept,
  );
  const tagOnlyRuntimes = mergeTagOnly(entries);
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
