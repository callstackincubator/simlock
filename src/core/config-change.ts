import { type Config, type ConfigLayerOptions, configFromLayers } from "./config.js";
import { isPlain, LIVE_SETTING_KEYS, valueAt } from "./settings-rows.js";
import { ConfigError } from "./validation.js";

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

// why: a key the loader still reads but nothing uses; a change drops it from the file and says so (ADR 0099 I9's `removed`).
const RETIRED_SETTING_KEYS = ["eventLog.rotateBytes"];

const FORBIDDEN_SEGMENTS = ["__proto__", "prototype", "constructor"];

/** why: ADR 0099 I12's first group: a key that cannot name a setting, or two keys one of which holds the other, is refused before the file is read. */
export function checkChangeKeys(keys: readonly string[]): void {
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
}

/** why: ADR 0099 I11: the whole file is checked as a start would load it, and a key the loader only warns about is refused too, as `config set` always refused it. */
export function checkConfigFile(file: unknown, options: ConfigLayerOptions): Config {
  if (!isPlain(file)) throw new ConfigError("config.json is not a JSON object");
  const unknownKeys: string[] = [];
  const { config } = configFromLayers(file, {
    ...options,
    warn: (message) => {
      if (message.startsWith("Unknown config key:")) unknownKeys.push(message);
    },
  });
  if (unknownKeys.length > 0) throw new ConfigError(unknownKeys.join("; "));
  return config;
}

/** why: ADR 0099 §1: a change is made on a copy of the parsed file; a missing parent is made for a set and left alone for an unset, and only own properties are read, so `__proto__` inherits nothing. */
export function applyConfigChange(
  file: unknown,
  change: ConfigChange,
): { readonly file: Record<string, unknown>; readonly removed: string[] } {
  if (!isPlain(file)) throw new ConfigError("config.json is not a JSON object");
  const copy = structuredClone(file);
  const removed = RETIRED_SETTING_KEYS.filter((key) => {
    const segments = key.split(".");
    const parent = parentOf(copy, segments, false);
    const field = segments.at(-1) as string;
    return (
      parent !== undefined && Object.hasOwn(parent, field) && Reflect.deleteProperty(parent, field)
    );
  });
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
  return { file: copy, removed };
}

/** why: ADR 0099 I23: a key is live when at least one row equals it or lies under it and every such row is live; a field inside a json row and a key with no row are not. */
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
  /** why: ADR 0099 I14: swaps the live values a call touched (it names the key or a parent) to the checked config's. */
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
