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

/** why: the levels a source pairs with each model, as its own listed model and runtime, indexed once so a merge reads each source in linear time. */
function pairedLevels(source: TagOnlySource): Map<string, Set<string>> {
  const runtimes = new Set(source.runtimes);
  const paired = new Map<string, Set<string>>();
  for (const model of source.models) {
    paired.set(
      model,
      new Set(ownLevels(source.modelRuntimes, model).filter((level) => runtimes.has(level))),
    );
  }
  return paired;
}

/** why: adds a level under a model, keeping the order levels first arrive in. */
function addLevel(map: Map<string, Set<string>>, model: string, level: string): void {
  const levels = map.get(model) ?? new Set<string>();
  levels.add(level);
  map.set(model, levels);
}

interface IndexedSource {
  readonly source: TagOnlySource;
  readonly paired: Map<string, Set<string>>;
}

/** why: the levels some source pairs with a model without listing them as tag-only; an untagged lease can take each of them. */
function untaggedLevels(indexed: readonly IndexedSource[]): Map<string, Set<string>> {
  const untagged = new Map<string, Set<string>>();
  for (const { source, paired } of indexed) {
    for (const [model, levels] of paired) {
      const marked = new Set(ownLevels(source.tagOnlyRuntimes, model));
      for (const level of levels) {
        if (!marked.has(level)) addLevel(untagged, model, level);
      }
    }
  }
  return untagged;
}

/** why: ADR 0118 §2: the one rule for merging tag-only levels, used by a platform's backends and by a gateway's workers: a level is tag-only for a model only when every source that pairs the two lists it as tag-only, since a source that serves it untagged lets an untagged lease take it. A model's levels come in the order sources first pair them. Each source is indexed once, so a joined worker's large catalog costs linear time, not a stall of the gateway. */
export function mergeTagOnlyRuntimes(
  sources: readonly TagOnlySource[],
): Record<string, string[]> | undefined {
  const indexed = sources.map((source) => ({ source, paired: pairedLevels(source) }));
  const untagged = untaggedLevels(indexed);
  const merged = new Map<string, Set<string>>();
  for (const { source, paired } of indexed) {
    for (const model of source.models) {
      const kept = ownLevels(source.modelRuntimes, model).filter(
        (level) =>
          paired.get(model)?.has(level) === true && untagged.get(model)?.has(level) !== true,
      );
      for (const level of kept) addLevel(merged, model, level);
    }
  }
  return merged.size === 0
    ? undefined
    : Object.fromEntries([...merged].map(([model, levels]) => [model, [...levels]]));
}
