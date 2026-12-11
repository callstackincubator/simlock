import { DispatchError, type DispatchSession } from "../dispatch/index.js";
import { consoleUrlField } from "../contract/grammar/index.js";
import { SETTINGS_FILE_PROBLEM_MAX, type SettingsRow } from "../contract/index.js";
import {
  applyConfigChange,
  checkChangeKeys,
  checkConfigFile,
  type Config,
  type ConfigChange,
  type ConfigLayerOptions,
  type DaemonMode,
  configFromLayers,
  isLiveChange,
  type LiveSettings,
  isPlain,
  PROGRAM_SETTING_KEYS,
  readConfigFile,
  SECRET_SETTING_KEYS,
  settingsRows,
  valueAt,
} from "../core/config/index.js";
import { ConfigError } from "../shared/validation/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { EventBus } from "../bus/index.js";
import { driversWithDefaults } from "../driver-registry/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";

export interface SettingsAnswer {
  readonly rows: SettingsRow[];
  readonly fileProblem?: string;
  readonly consoleUrl: string | null;
}

/** why: ADR 0099 §2: the one handle both dispatchers read settings through. */
export interface Settings {
  get(): Promise<SettingsAnswer>;
  /** why: ADR 0099 §6: a restart of a daemon whose file does not load would stop it and not bring it back. */
  fileProblem(): Promise<string | undefined>;
  set(
    input: ConfigChange,
    caller: DispatchSession,
  ): Promise<SettingsAnswer & { removed: string[] }>;
}

export interface ConfigSettingsOptions {
  readonly configPath: string;
  readonly dataDirectory: string;
  readonly eventBus: Pick<EventBus, "emit">;
  readonly live: LiveSettings;
  readonly filesystem: Filesystem;
  /** why: the options the config was loaded with at start, so a later read of the file means what a start would. */
  readonly layerOptions: ConfigLayerOptions;
  readonly role: DaemonMode;
  /** why: what `config.get` answers, unmasked. */
  readonly running: Config;
}

type Plain = Record<string, unknown>;

function withoutKey(source: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (!isPlain(source) || head === undefined) return source;
  const { [head]: child, ...others } = source;
  return rest.length === 0 || child === undefined
    ? others
    : { ...others, [head]: withoutKey(child, rest) };
}

// why: the loader's text names the offending header or value, and what an operator pasted under a secret key may be the credential itself; the answer keeps the key and drops the rest.
function messageOf(error: unknown): string {
  const message = errorMessage(error);
  const path = /^Invalid config value for "([^"]+)"/.exec(message)?.[1];
  if (
    path !== undefined &&
    SECRET_SETTING_KEYS.some(
      (key) => path === key || (/^[.[]/.test(path.slice(key.length)) && path.startsWith(key)),
    )
  ) {
    return `Invalid config value for "${path}": the key holds a secret, so the reason is not shown; check it in config.json`;
  }
  return message.length > SETTINGS_FILE_PROBLEM_MAX
    ? `${message.slice(0, SETTINGS_FILE_PROBLEM_MAX - 1)}…`
    : message;
}

export function createConfigSettings(options: ConfigSettingsOptions): Settings {
  const load = (file: unknown): Config => {
    const { config } = configFromLayers(file, { ...options.layerOptions, warn: () => {} });
    return { ...config, drivers: driversWithDefaults(config.drivers, options.dataDirectory) };
  };

  const get = async (): Promise<SettingsAnswer> => {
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
  };

  const settle = async (input: ConfigChange, caller: DispatchSession) => {
    const keys = [...Object.keys(input.set), ...input.unset];
    const refuse = (error: unknown): never => {
      if (!(error instanceof ConfigError)) throw error;
      throw new DispatchError("BAD_REQUEST", error.message);
    };
    try {
      checkChangeKeys(keys);
    } catch (error: unknown) {
      refuse(error);
    }
    const { changed, checked, removed } = await (async () => {
      try {
        const before = await readConfigFile(options.filesystem, options.configPath);
        const { file: changed, removed } = applyConfigChange(before, input);
        // why: ADR 0099 §5: the file before and after is compared, so a parent key and a removal are refused as the key itself is.
        const program =
          caller.via === "socket"
            ? undefined
            : PROGRAM_SETTING_KEYS.find(
                (key) =>
                  JSON.stringify(valueAt(before, key.split("."))) !==
                  JSON.stringify(valueAt(changed, key.split("."))),
              );
        if (program !== undefined) {
          throw new DispatchError(
            "FORBIDDEN",
            `${program} names a program the daemon runs. Set it on the daemon's machine with simlock config set.`,
          );
        }
        return { changed, removed, checked: checkConfigFile(changed, options.layerOptions) };
      } catch (error: unknown) {
        if (!(error instanceof ConfigError)) throw error;
        return refuse(
          new ConfigError(`Invalid config after setting ${keys.join(", ")}: ${messageOf(error)}`),
        );
      }
    })();
    // why: owner-only on every write, as `config set` does: the file can hold `gateway.token`, and the atomic rename replaces a mode set by hand.
    await options.filesystem.writeFileAtomic(
      options.configPath,
      `${JSON.stringify(changed, null, 2)}\n`,
      { mode: 0o600 },
    );
    options.live.swap(checked, keys);
    const answer = await get();
    options.eventBus.emit(
      "config.changed",
      {
        keys,
        applied: isLiveChange(keys, answer.rows) ? "live" : "restart",
        requesterId: caller.principal,
      },
      "daemon",
    );
    return { ...answer, removed };
  };

  // why: ADR 0099 §1: one change at a time, so two calls at once each read the file the other wrote.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    get,
    fileProblem: async () => (await get()).fileProblem,
    set(input, caller) {
      const run = queue.then(() => settle(input, caller));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
