/** why: the part of a catalog entry the tag-only rule reads; a driver's catalog entry and a worker's platform catalog both fit it. */
export interface TagOnlySource {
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

/** why: ADR 0118 §2: the one rule for merging tag-only levels, used by a platform's backends and by a gateway's workers: a level is tag-only for a model only when every source that pairs the two (a listed model, a listed runtime) lists it as tag-only, since a source that serves it untagged lets an untagged lease take it. A model's levels come in the order sources first pair them. */
export function mergeTagOnlyRuntimes(
  sources: readonly TagOnlySource[],
): Record<string, string[]> | undefined {
  const merged = new Map<string, string[]>();
  for (const source of sources) {
    for (const model of source.models) {
      for (const level of ownLevels(source.modelRuntimes, model)) {
        if (!source.runtimes.includes(level)) continue;
        const everyoneAgrees = sources.every(
          (other) =>
            !other.models.includes(model) ||
            !other.runtimes.includes(level) ||
            !ownLevels(other.modelRuntimes, model).includes(level) ||
            ownLevels(other.tagOnlyRuntimes, model).includes(level),
        );
        if (!everyoneAgrees) continue;
        const kept = merged.get(model) ?? [];
        if (!kept.includes(level)) kept.push(level);
        merged.set(model, kept);
      }
    }
  }
  return merged.size === 0 ? undefined : Object.fromEntries(merged);
}
