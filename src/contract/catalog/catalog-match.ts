import type { DeviceClass } from "../device-schemas.js";

interface CatalogNames {
  readonly models: readonly string[];
  readonly modelAliases: Readonly<Record<string, readonly string[]>>;
}

export function findCatalogModel(entry: CatalogNames, name: string): string | undefined {
  const wanted = fold(name);
  return entry.models.find(
    (model) =>
      fold(model) === wanted ||
      ownList(entry.modelAliases, model).some((alias) => fold(alias) === wanted),
  );
}

/** why: Locale-independent, so two hosts on different locales fold a name alike. */
function fold(name: string): string {
  return name.toLowerCase();
}

/** why: A record lookup that ignores inherited keys, so a model named `constructor` reads nothing. */
function ownList(
  record: Readonly<Record<string, readonly string[]>>,
  key: string,
): readonly string[] {
  return (Object.hasOwn(record, key) ? record[key] : undefined) ?? [];
}

/** why: A model's class in a catalog entry; an inherited key like `constructor` is no class. */
export function modelClass(
  entry: { readonly modelClasses: Readonly<Record<string, DeviceClass>> },
  model: string,
): DeviceClass | undefined {
  return Object.hasOwn(entry.modelClasses, model) ? entry.modelClasses[model] : undefined;
}

export function pairedRuntimes(
  entry: { readonly modelRuntimes: Readonly<Record<string, readonly string[]>> },
  model: string,
): readonly string[] {
  return (Object.hasOwn(entry.modelRuntimes, model) ? entry.modelRuntimes[model] : undefined) ?? [];
}

/** why: ADR 0118 §2: the levels a lease naming no image tag may take for `model`: its paired levels minus those only a tag reaches; a catalog that lists none is read as today. */
export function untaggedRuntimes(
  entry: {
    readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
    readonly tagOnlyRuntimes?: Readonly<Record<string, readonly string[]>> | undefined;
  },
  model: string,
): readonly string[] {
  const tagOnly = Object.hasOwn(entry.tagOnlyRuntimes ?? {}, model)
    ? entry.tagOnlyRuntimes?.[model]
    : undefined;
  return pairedRuntimes(entry, model).filter((runtime) => tagOnly?.includes(runtime) !== true);
}

/** why: ADR 0118 §2 and ADR 0078 §1: a level a plain lease does not get, because only a tag reaches it and the worker's default image tag is not one of the tags that carry it here. */
export function needsImageTag(
  entry: {
    readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
    readonly tagOnlyRuntimes?: Readonly<Record<string, readonly string[]>> | undefined;
    readonly defaultImageTag?: string | undefined;
    readonly images?: readonly { readonly runtime: string; readonly tag: string }[] | undefined;
  },
  model: string,
  level: string,
): boolean {
  if (untaggedRuntimes(entry, model).includes(level)) return false;
  const tag = entry.defaultImageTag;
  return (
    tag === undefined ||
    !(entry.images ?? []).some((image) => image.runtime === level && image.tag === tag)
  );
}

export function classCandidates(
  entry: CatalogNames & { readonly modelClasses: Readonly<Record<string, DeviceClass>> },
  deviceClass: DeviceClass,
  preferences: readonly string[],
): readonly string[] {
  return preferences.flatMap((name) => {
    const model = findCatalogModel(entry, name);
    return model !== undefined && modelClass(entry, model) === deviceClass ? [model] : [];
  });
}
