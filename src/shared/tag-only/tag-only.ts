/** why: the part of a catalog entry the tag-only rule reads; a driver's catalog entry and a worker's platform catalog both fit it. */
interface TagOnlySource {
  readonly models: readonly string[];
  readonly runtimes: readonly string[];
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
  readonly tagOnlyRuntimes?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** why: own keys only: a model a catalog names `constructor` must not read Object.prototype's. */
function ownLevels(
  record: Readonly<Record<string, readonly string[]>> | undefined,
  model: string,
): readonly string[] {
  return record !== undefined && Object.hasOwn(record, model) ? (record[model] ?? []) : [];
}

/** why: whether a source pairs the level with the model, as its own listed model and runtime. */
function pairs(source: TagOnlySource, model: string, level: string): boolean {
  return (
    source.models.includes(model) &&
    source.runtimes.includes(level) &&
    ownLevels(source.modelRuntimes, model).includes(level)
  );
}

/** why: ADR 0118 §2: the one rule for merging tag-only levels, used by a platform's backends and by a gateway's workers: a level is tag-only for a model only when every source that pairs the two lists it as tag-only, since a source that serves it untagged lets an untagged lease take it. A model's levels come in the order sources first pair them. */
export function mergeTagOnlyRuntimes(
  sources: readonly TagOnlySource[],
): Record<string, string[]> | undefined {
  const merged = new Map<string, string[]>();
  for (const source of sources) {
    for (const model of source.models) {
      const kept = ownLevels(source.modelRuntimes, model).filter(
        (level) =>
          pairs(source, model, level) &&
          sources.every(
            (other) =>
              !pairs(other, model, level) ||
              ownLevels(other.tagOnlyRuntimes, model).includes(level),
          ),
      );
      if (kept.length > 0) {
        merged.set(model, [...new Set([...(merged.get(model) ?? []), ...kept])]);
      }
    }
  }
  return merged.size === 0 ? undefined : Object.fromEntries(merged);
}
