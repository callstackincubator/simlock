import type { ConfigMigration, DriverConfigEntry } from "../../../../core/config/index.js";
import type { BackendDefinition } from "../../../../driver-api/index.js";
import {
  booleanValue,
  invalidValue,
  objectValidator,
  positiveInteger,
  positiveNumber,
  stringArray,
  type Validator,
} from "../../../../shared/validation/index.js";

// why: ADR 0131 §4: the simulator backend, the iOS platform's default: the one backend that makes virtual devices, and none takes an image tag. Its component ids are the runtime versions, as the platform has always named them.
export const simctlBackendDefinition: BackendDefinition = {
  default: true,
  id: "simctl",
  platform: "ios",
  unnamedInRows: true,
  virtual: {
    components: {
      idFor: (version) => version,
      owns: () => true,
      ownsReceipt: () => true,
      versionOf: (component) => component,
    },
    imageTags: false,
  },
};

/** why: the simulator backend's own keys of the `ios` section. */
export interface SimctlDriverConfig {
  readonly slim: {
    /** why: the categories a slim device leaves on (ADR 0133 §6); undefined leaves none on, and a category the list does not name is off, one added later included. */
    readonly except?: readonly string[];
    /** why: services a slim device keeps running whatever the categories turn off (ADR 0133 §6). */
    readonly keep?: readonly string[];
    /** why: services a slim device turns off that simslim does not manage (ADR 0133 §5). */
    readonly exclude?: readonly string[];
    /** why: a slim device gets its own boot deadline, because CI runners are slow. */
    readonly bootTimeoutMs: number;
  };
  readonly full: {
    /** why: a full simulator boot (and a recovery or seed boot) may take this long before it is given up. */
    readonly bootTimeoutMs: number;
  };
  readonly simulator: {
    /** why: `false` sets each simulator's volume to 0 after every boot. */
    readonly audio: boolean;
    /** why: a `simctl clone` or `simctl create` of a whole simulator may take this long before the driver stops waiting. */
    readonly createTimeoutMs: number;
    /** why: `false` shows each simulator Simlock boots in DeviceHub or Simulator.app; it needs `drivers.ios.deviceSet: default`. */
    readonly headless: boolean;
    /** why: ADR 0117: this many simulator boots run together; the rest wait their turn, first come first served. Optional so a caller that writes a whole section stays valid. */
    readonly maxConcurrentBoots?: number;
  };
  readonly sandbox: {
    /** why: ADR 0103 §1: a worker sandboxes every simulator it leases only when its operator turns this on. */
    readonly enabled: boolean;
    /** why: the loopback ports a sandboxed simulator may reach once a lease's `reverse` opens one (ADR 0103 §6). */
    readonly reversePorts: readonly number[];
  };
}

const DEFAULT_REVERSE_PORTS = [3000, 4200, 5173, 8080, 8081, 8097, 19000, 19001, 19002, 19006];
const MAX_REVERSE_PORTS = 100;
const MAX_PORT = 65_535;

/** why: ADR 0103 §6: the ports are whole numbers the profile text is built from, so nothing else may reach it; a repeat is kept once. */
const reversePorts: Validator = (value, path) => {
  const expected = `at most ${String(MAX_REVERSE_PORTS)} whole numbers from 1 to ${String(MAX_PORT)}`;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REVERSE_PORTS) {
    throw invalidValue(path, expected);
  }
  const ports = value as unknown[];
  if (
    !ports.every(
      (port) => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= MAX_PORT,
    )
  ) {
    throw invalidValue(path, expected);
  }
  return [...new Set(ports as number[])];
};

// why: the slim categories as they were when `ios.slim.categories` became `ios.slim.except`. The migration turns an old list round against them, so this list is frozen: a category added later was in no old file. A simslim that drops one of them needs a migration of its own.
const CATEGORIES_AT_RENAME = [
  "widgets",
  "siri",
  "search",
  "icloud",
  "store",
  "pim",
  "web",
  "family",
  "health",
  "photos",
  "apps",
  "messaging",
  "connectivity",
  "telemetry",
  "mdm",
  "other",
];
// why: a dropped name is a key in the answer of `settings.set`, which holds a key to 200 characters.
const DROPPED_NAME_MAX = 64;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListOfText(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");
}

/** why: ADR 0133 §6: `categories` named what is off and `except` names what stays on, so the list is turned round. A value that is no list of text moves unread, and the loader refuses it under the new name. */
const slimNamesMigration: ConfigMigration = {
  migrate(section) {
    const slim = section["slim"];
    if (!isObject(slim)) return undefined;
    const { categories, include, ...next } = slim;
    const renamed: { from: string; to: string }[] = [];
    const dropped: { key: string; reason: string }[] = [];
    const carry = (from: string, to: string, value: unknown): boolean => {
      if (!Object.hasOwn(slim, from)) return false;
      if (Object.hasOwn(slim, to)) {
        dropped.push({ key: `slim.${from}`, reason: `ios.slim.${to} is set too` });
        return false;
      }
      next[to] = value;
      renamed.push({ from: `slim.${from}`, to: `slim.${to}` });
      return true;
    };

    if (!isListOfText(categories)) {
      carry("categories", "except", categories);
    } else if (
      carry(
        "categories",
        "except",
        CATEGORIES_AT_RENAME.filter((name) => !categories.includes(name)),
      )
    ) {
      for (const name of new Set(categories)) {
        if (CATEGORIES_AT_RENAME.includes(name)) continue;
        dropped.push({
          key: `slim.categories.${name.slice(0, DROPPED_NAME_MAX)}`,
          reason: "no slim category has this name",
        });
      }
    }
    carry("include", "keep", include);
    if (renamed.length === 0 && dropped.length === 0) return undefined;
    return { section: { ...section, slim: next }, renamed, dropped };
  },
};

export const simctlDriverConfig: DriverConfigEntry<SimctlDriverConfig> = {
  platform: "ios",
  defaults: {
    slim: { bootTimeoutMs: 600_000 },
    full: { bootTimeoutMs: 300_000 },
    simulator: { audio: true, createTimeoutMs: 30_000, headless: true, maxConcurrentBoots: 1 },
    sandbox: { enabled: false, reversePorts: DEFAULT_REVERSE_PORTS },
  },
  // why: ADR 0083 §1: the two lists are checked on the merged config, because the file and the overrides are validated one layer at a time.
  check: (section: SimctlDriverConfig) => {
    const { exclude = [], keep = [] } = section.slim;
    const both = [...new Set(keep.filter((name) => exclude.includes(name)))].sort();
    if (both.length > 0) {
      throw invalidValue(
        "ios.slim",
        `no service in both ios.slim.keep and ios.slim.exclude (${both.join(", ")})`,
      );
    }
  },
  migrations: [slimNamesMigration],
  validators: {
    slim: objectValidator({
      except: stringArray,
      bootTimeoutMs: positiveNumber,
      keep: stringArray,
      exclude: stringArray,
    }),
    full: objectValidator({ bootTimeoutMs: positiveNumber }),
    simulator: objectValidator({
      audio: booleanValue,
      createTimeoutMs: positiveNumber,
      headless: booleanValue,
      maxConcurrentBoots: positiveInteger,
    }),
    sandbox: objectValidator({ enabled: booleanValue, reversePorts }),
  },
};

/** why: the `ios` section whole carries the simulators' settings under their own keys; with no `slim` nothing is slimmed, with no `simulator` audio stays on and no window opens. */
export function simctlConfigOf(section: object | undefined): Partial<SimctlDriverConfig> {
  return (section as Partial<SimctlDriverConfig> | undefined) ?? {};
}

/** why: ADR 0128: a cleanup makes and boots nothing, so it opens no window; the sandbox is refused in Xcode's set, and the settings being cleaned up may ask for both. */
export function simctlCleanupSection(
  section: Readonly<Record<string, unknown>> | undefined,
  deviceSet: "default" | "simlock",
): Readonly<Record<string, unknown>> {
  const config = simctlConfigOf(section);
  return {
    ...section,
    simulator: { ...config.simulator, headless: true },
    ...(deviceSet === "default" ? { sandbox: { ...config.sandbox, enabled: false } } : {}),
  };
}
