import { ConfigError } from "../../shared/validation/index.js";
import { isObject as isPlainObject } from "./config-helpers.js";
import type {
  ConfigDrop,
  ConfigLayerOptions,
  ConfigMigration,
  ConfigMigrationResult,
  ConfigRename,
} from "./config-types.js";

export interface MigrationEntries {
  readonly driverSections?: ConfigLayerOptions["driverSections"] | undefined;
  readonly modules?: ConfigLayerOptions["modules"] | undefined;
}

export interface MigratedConfig {
  readonly file: unknown;
  readonly renamed: readonly ConfigRename[];
  readonly dropped: readonly ConfigDrop[];
}

const NEW_HOME = "capacity.config";
const RESOURCE_KEYS = ["limits", "ramBudget"] as const;

function own(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key);
}

/** why: `value` moves under `target` leaf by leaf; the value already there wins, and each old value that lost is dropped under its own old name. */
function moveInto(
  value: unknown,
  target: Record<string, unknown>,
  key: string,
  oldName: string,
  newName: string,
  outcome: { moved: boolean; readonly dropped: ConfigDrop[] },
): void {
  if (!own(target, key)) {
    target[key] = value;
    outcome.moved = true;
    return;
  }
  const current = target[key];
  if (isPlainObject(value) && isPlainObject(current)) {
    for (const [child, childValue] of Object.entries(value)) {
      moveInto(childValue, current, child, `${oldName}.${child}`, `${newName}.${child}`, outcome);
    }
    return;
  }
  outcome.dropped.push({ key: oldName, reason: `${newName} is set too` });
}

type Found = { readonly renamed: ConfigRename[]; readonly dropped: ConfigDrop[] };

// why: `capacity` or `capacity.config` that is no object is refused by validation first, so nothing moves under it.
function capacityAllowsMove(capacity: unknown): boolean {
  if (capacity === undefined) return true;
  if (!isPlainObject(capacity)) return false;
  return capacity["config"] === undefined || isPlainObject(capacity["config"]);
}

function copyOfObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? { ...value } : {};
}

// why: one old name either moves value by value under the new home or, under `fixed` (the one strategy that does not use it), is dropped whole; any other strategy value moves it, so correcting a mistyped one deletes nothing.
function carryKey(
  key: string,
  value: unknown,
  home: { readonly strategy: unknown; readonly config: Record<string, unknown> },
  found: Found,
): void {
  if (home.strategy === "fixed") {
    found.dropped.push({
      key,
      reason: `capacity.strategy is "${String(home.strategy)}", which does not use it`,
    });
    return;
  }
  const outcome = { moved: false, dropped: found.dropped };
  moveInto(value, home.config, key, key, `${NEW_HOME}.${key}`, outcome);
  if (outcome.moved) found.renamed.push({ from: key, to: `${NEW_HOME}.${key}` });
}

function carryResourceKeys(file: Record<string, unknown>, next: Record<string, unknown>): Found {
  const found: Found = { renamed: [], dropped: [] };
  const capacity = copyOfObject(file["capacity"]);
  const config = copyOfObject(capacity["config"]);
  for (const key of RESOURCE_KEYS.filter((name) => own(file, name))) {
    delete next[key];
    carryKey(key, file[key], { strategy: capacity["strategy"], config }, found);
  }
  if (found.renamed.length > 0 || own(capacity, "config")) capacity["config"] = config;
  if (found.renamed.length > 0 || own(file, "capacity")) next["capacity"] = capacity;
  return found;
}

const coreMigration: ConfigMigration = {
  migrate(file) {
    const eventLog = file["eventLog"];
    const hasRotate = isPlainObject(eventLog) && own(eventLog, "rotateBytes");
    const carries =
      RESOURCE_KEYS.some((key) => own(file, key)) && capacityAllowsMove(file["capacity"]);
    if (!carries && !hasRotate) return undefined;

    const next: Record<string, unknown> = { ...file };
    const found = carries ? carryResourceKeys(file, next) : { renamed: [], dropped: [] };
    if (hasRotate) {
      next["eventLog"] = Object.fromEntries(
        Object.entries(eventLog).filter(([name]) => name !== "rotateBytes"),
      );
      found.dropped.push({ key: "eventLog.rotateBytes", reason: "it is no longer used" });
    }
    return { section: next, ...found };
  },
};

// why: a section is read where the entry's keys live and put back there, so one runner serves a driver's list and a module's.
interface Place {
  readonly prefix: string;
  readonly read: (file: Record<string, unknown>) => unknown;
  readonly write: (
    file: Record<string, unknown>,
    section: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly migrations: readonly ConfigMigration[];
}

const coreMigrations: readonly ConfigMigration[] = [coreMigration];

function placesOf(options: MigrationEntries): Place[] {
  return [
    {
      prefix: "",
      read: (file: Record<string, unknown>) => file,
      write: (_file: Record<string, unknown>, section: Record<string, unknown>) => section,
      migrations: coreMigrations,
    },
    ...(options.driverSections ?? []).map((entry) => ({
      prefix: `${entry.platform}.`,
      read: (file: Record<string, unknown>) => file[entry.platform],
      write: (file: Record<string, unknown>, section: Record<string, unknown>) => ({
        ...file,
        [entry.platform]: section,
      }),
      migrations: entry.migrations ?? [],
    })),
    ...(options.modules ?? []).map((entry) => ({
      prefix: `capabilities.${entry.name}.`,
      read: (file: Record<string, unknown>) =>
        isPlainObject(file["capabilities"]) ? file["capabilities"][entry.name] : undefined,
      write: (file: Record<string, unknown>, section: Record<string, unknown>) => ({
        ...file,
        capabilities: { ...(file["capabilities"] as object), [entry.name]: section },
      }),
      migrations: entry.migrations ?? [],
    })),
  ];
}

/** why: I2: core's migrations first, then the driver entries, then the module entries, each in list order; running it on its own answer changes nothing. */
export function migrateConfig(file: unknown, options: MigrationEntries): MigratedConfig {
  if (!isPlainObject(file)) return { file, renamed: [], dropped: [] };
  let current: Record<string, unknown> = file;
  const found: Found = { renamed: [], dropped: [] };
  const absorb = (result: ConfigMigrationResult, prefix: string): void => {
    found.renamed.push(
      ...result.renamed.map((r) => ({ from: prefix + r.from, to: prefix + r.to })),
    );
    found.dropped.push(...result.dropped.map((d) => ({ key: prefix + d.key, reason: d.reason })));
  };
  for (const place of placesOf(options)) {
    for (const migration of place.migrations) {
      const section = place.read(current);
      if (!isPlainObject(section)) continue;
      const result = migration.migrate(structuredClone(section));
      if (result === undefined) continue;
      current = place.write(current, result.section);
      absorb(result, place.prefix);
    }
  }
  return { file: current, ...found };
}

function hasPath(file: unknown, path: readonly string[]): boolean {
  let current: unknown = file;
  for (const segment of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return false;
    current = current[segment];
  }
  return true;
}

const REFUSAL = /^Invalid config value for "([^"]+)"/;

/** why: I6: a refusal under a new name says where the file sets it when the file as it was read sets only the old name and the change did not name that setting. */
export function addOldName(
  error: ConfigError,
  read: { readonly original: unknown; readonly keys: readonly string[] },
  options: MigrationEntries,
): ConfigError {
  const path = REFUSAL.exec(error.message)?.[1];
  if (path === undefined) return error;
  const { renamed } = migrateConfig(read.original, options);
  // why: with chained migrations (a to b, b to c) the renames are walked back from the last, each one that made the name moving it to where it was; the name said is the nearest one the file as read sets, since a merge can leave a walked-back name the file never held.
  let old: string | undefined;
  let walked = path;
  for (const { from, to } of renamed.toReversed()) {
    if (walked !== to && !walked.startsWith(`${to}.`)) continue;
    walked = from + walked.slice(to.length);
    if (old === undefined && hasPath(read.original, walked.split("."))) old = walked;
  }
  if (old === undefined) return error;
  const named = read.keys.some(
    (key) => key === path || path.startsWith(`${key}.`) || key.startsWith(`${path}.`),
  );
  // why: a refused value is in the carried-over file, so the file as read holds it under the old name or under the new one.
  if (named || hasPath(read.original, path.split("."))) return error;
  return new ConfigError(`${error.message} (config.json sets it as ${old})`);
}
