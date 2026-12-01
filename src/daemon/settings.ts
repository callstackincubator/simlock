import { consoleUrlField, type SettingsRow } from "../contract/index.js";
import {
  type Config,
  type ConfigLayerOptions,
  type DaemonMode,
  configFromLayers,
  readConfigFile,
  settingsRows,
} from "../core/index.js";
import { driversWithDefaults } from "../driver-registry/index.js";
import type { Filesystem } from "../ports/index.js";

const FILE_PROBLEM_MAX = 2000;

export interface SettingsAnswer {
  readonly rows: SettingsRow[];
  readonly fileProblem?: string;
  readonly consoleUrl: string | null;
}

/** why: ADR 0099 §2: the one handle both dispatchers read settings through. */
export interface Settings {
  get(): Promise<SettingsAnswer>;
}

export interface ConfigSettingsOptions {
  readonly configPath: string;
  readonly dataDirectory: string;
  readonly filesystem: Filesystem;
  /** why: the options the config was loaded with at start, so a later read of the file means what a start would. */
  readonly layerOptions: ConfigLayerOptions;
  readonly role: DaemonMode;
  /** why: what `config.get` answers, unmasked. */
  readonly running: Config;
}

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valueAt(source: unknown, path: readonly string[]): unknown {
  let current = source;
  for (const part of path) {
    if (!isPlain(current)) return undefined;
    current = current[part];
  }
  return current;
}

function withoutKey(source: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (!isPlain(source) || head === undefined) return source;
  const { [head]: child, ...others } = source;
  return rest.length === 0 || child === undefined
    ? others
    : { ...others, [head]: withoutKey(child, rest) };
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > FILE_PROBLEM_MAX ? `${message.slice(0, FILE_PROBLEM_MAX - 1)}…` : message;
}

export function createConfigSettings(options: ConfigSettingsOptions): Settings {
  const load = (file: unknown): Config => {
    const { config } = configFromLayers(file, { ...options.layerOptions, warn: () => {} });
    return { ...config, drivers: driversWithDefaults(config.drivers, options.dataDirectory) };
  };

  return {
    async get() {
      let file: unknown = {};
      let saved: Config | undefined;
      let fileProblem: string | undefined;
      try {
        file = await readConfigFile(options.filesystem, options.configPath);
        saved = load(file);
      } catch (error: unknown) {
        fileProblem = messageOf(error);
      }
      const defaults = (key: string): unknown => {
        const path = key.split(".");
        try {
          if (saved === undefined) return valueAt(load({}), path);
          if (valueAt(file, path) === undefined) return valueAt(saved, path);
          return valueAt(load(withoutKey(file, path)), path);
        } catch {
          return undefined;
        }
      };
      const running = options.running as unknown as Plain;
      const http = (saved ?? options.running).http;
      return {
        rows: settingsRows({
          running,
          saved: saved as unknown as Plain | undefined,
          defaults,
          file,
          role: options.role,
          modules: options.layerOptions.modules ?? [],
        }),
        ...(fileProblem === undefined ? {} : { fileProblem }),
        consoleUrl: consoleUrlField(http).consoleUrl ?? null,
      };
    },
  };
}
