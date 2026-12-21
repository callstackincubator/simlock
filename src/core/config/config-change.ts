import { type Config, type ConfigLayerOptions, configFromLayers } from "./config.js";
import { isPlain, LIVE_SETTING_KEYS, valueAt } from "./settings-rows.js";
import {
  addOldName,
  type MigratedConfig,
  type MigrationEntries,
  migrateConfig,
} from "./config-migrations.js";
import { ConfigError } from "../../shared/validation/index.js";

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

/** why: a change's own keys put alone into an empty file, `null` for a key to unset. */
function aloneFile(change: ConfigChange, unset: readonly string[]): Record<string, unknown> {
  const alone: Record<string, unknown> = {};
  const place = (key: string, value: unknown): void => {
    const segments = key.split(".");
    let target = alone;
    for (const segment of segments.slice(0, -1)) {
      if (!isPlain(target[segment])) target[segment] = {};
      target = target[segment] as Record<string, unknown>;
    }
    target[segments.at(-1) as string] = value;
  };
  for (const [key, value] of Object.entries(change.set)) place(key, value);
  for (const key of unset) place(key, null);
  return alone;
}

/** why: ADR 0132 §7: an old name can no longer be set or cleared; the change's own keys, put alone into an empty file, would make a migration act. A cleared `capacity` or `capacity.config` is `null` there and stops a move that the real file would see, so the file is also tried with each cleared key left out. */
function refuseOldNames(change: ConfigChange, options: MigrationEntries): void {
  const names = new Set<string>();
  for (const unset of [
    change.unset,
    ...change.unset.map((left) => change.unset.filter((key) => key !== left)),
  ]) {
    const { renamed, dropped } = migrateConfig(aloneFile(change, unset), options);
    for (const name of [...renamed.map((r) => r.from), ...dropped.map((d) => d.key)]) {
      names.add(name);
    }
  }
  if (names.size === 0) return;
  const keys = [...Object.keys(change.set), ...change.unset];
  throw new ConfigError(
    `Invalid config after setting ${keys.join(", ")}: ${[...names].map((n) => `Unknown config key: "${n}"`).join("; ")}`,
  );
}

const FORBIDDEN_SEGMENTS = ["__proto__", "prototype", "constructor"];

/** why: a key that cannot name a setting, two keys one of which holds the other, or an old setting name is refused before the file is read. */
export function checkChangeKeys(change: ConfigChange, options: MigrationEntries): void {
  const keys = [...Object.keys(change.set), ...change.unset];
  for (const key of keys) {
    const segments = key.split(".");
    if (segments.some((segment) => segment === "" || FORBIDDEN_SEGMENTS.includes(segment))) {
      throw new ConfigError(`Invalid config key: ${key}`);
    }
  }
  keys.forEach((first, index) => {
    for (const second of keys.slice(index + 1)) {
      if (first === second || second.startsWith(`${first}.`) || first.startsWith(`${second}.`)) {
        throw new ConfigError(`Keys overlap: ${first} and ${second}`);
      }
    }
  });
  // why: ADR 0132 §7: an old name can no longer be set or cleared, and that is known from the keys alone.
  refuseOldNames(change, options);
}

/** why: the whole file is checked as a start would load it, and a key the loader only warns about is refused too, as `config set` always refused it. */
export function checkConfigFile(
  file: unknown,
  options: ConfigLayerOptions,
  read?: { readonly original: unknown; readonly keys: readonly string[] },
): Config {
  if (!isPlain(file)) throw new ConfigError("config.json is not a JSON object");
  const unknownKeys: string[] = [];
  const { config } = (() => {
    try {
      return configFromLayers(file, {
        ...options,
        warn: (message) => {
          if (message.startsWith("Unknown config key:")) unknownKeys.push(message);
        },
      });
    } catch (error: unknown) {
      // why: I6: the file the change was made on is the carried-over one, so the old name is looked up in the file as it was read.
      throw error instanceof ConfigError && read !== undefined
        ? addOldName(error, read, options)
        : error;
    }
  })();
  if (unknownKeys.length > 0) throw new ConfigError(unknownKeys.join("; "));
  return config;
}

/** why: ADR 0099 §1: a change is made on a copy of the parsed file; a missing parent is made for a set and left alone for an unset, and only own properties are read, so `__proto__` inherits nothing. */
export function applyConfigChange(
  file: unknown,
  change: ConfigChange,
  options: MigrationEntries,
): {
  readonly file: Record<string, unknown>;
  readonly removed: string[];
  readonly migrated: MigratedConfig;
} {
  if (!isPlain(file)) throw new ConfigError("config.json is not a JSON object");
  // why: ADR 0132 §4: the old names are carried over in the same write, so the change is made on the new names.
  const migrated = migrateConfig(file, options);
  const copy = structuredClone(migrated.file as Record<string, unknown>);
  const removed = migrated.dropped.map((drop) => drop.key);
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
  return { file: copy, removed, migrated };
}

/** why: a key is live when at least one row equals it or lies under it and every such row is live; a field inside a json row and a key with no row are not. */
export function isLiveChange(
  keys: readonly string[],
  rows: readonly { readonly key: string; readonly apply: "live" | "restart" }[],
): boolean {
  return keys.every((key) => {
    const covered = rows.filter((row) => row.key === key || row.key.startsWith(`${key}.`));
    return covered.length > 0 && covered.every((row) => row.apply === "live");
  });
}

type LiveFields = Pick<Config, "idle" | "diskPressure">;

// why: a reader that holds this object reads the field on every use, so a saved value reaches it with no copy of a number to go stale.
function liveView<Section extends object>(source: Section): Section {
  const view = {} as Section;
  for (const field of Object.keys(source) as (keyof Section & string)[]) {
    Object.defineProperty(view, field, { enumerable: true, get: () => source[field] });
  }
  return view;
}

export interface LiveSettings extends LiveFields {
  /** why: swaps the live values a call touched (it names the key or a parent) to the checked config's. */
  swap(checked: Config, keys: readonly string[]): void;
}

/** why: ADR 0099 §3: the running config's `idle` and `diskPressure` are these objects, so the three live keys apply as they are saved. */
export function createLiveSettings(config: LiveFields): LiveSettings {
  const state = { idle: { ...config.idle }, diskPressure: { ...config.diskPressure } };
  return {
    idle: liveView(state.idle),
    diskPressure: liveView(state.diskPressure),
    swap(checked, keys) {
      for (const key of LIVE_SETTING_KEYS) {
        if (!keys.some((named) => key === named || key.startsWith(`${named}.`))) continue;
        const [section, field] = key.split(".") as ["idle" | "diskPressure", string];
        (state[section] as Record<string, unknown>)[field] = valueAt(checked, [section, field]);
      }
    },
  };
}
