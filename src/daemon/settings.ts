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
  MACHINE_ONLY_SETTINGS,
  readConfigWithText,
  saveConfigFile,
  SECRET_SETTING_KEYS,
  settingsRows,
  valueAt,
} from "../core/config/index.js";
import { ConfigError } from "../shared/validation/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { EventBus } from "../bus/index.js";
import { driversWithDefaults } from "../driver-registry/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { ConfigDrop, ConfigRename } from "../core/config/index.js";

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
  /** why: ADR 0132 §4: once the daemon runs, a file with old names is rewritten after one backup; it says what became of the file in the log and never rejects. */
  migrate(): Promise<void>;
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
  readonly logger: Pick<Logger, "debug" | "info" | "warn">;
  /** why: the running package's own version, which names the backup. */
  readonly version: string;
}

// why: ADR 0142 §8: a worker's own say over its gateway, so the gateway's link cannot change it.
const GATEWAY_LOCKED_SETTING_KEYS: readonly string[] = ["gateway.allowDowngrade"];

// why: the contract holds `removed` to this many names; the log has them all.
const REMOVED_MAX = 10;

/** why: I5: what became of the old names, said once each and never with a value, except an unknown name in an old `ios.slim.categories` (ADR 0133). */
export function logMigrations(
  logger: Pick<Logger, "info" | "warn">,
  found: { readonly renamed: readonly ConfigRename[]; readonly dropped: readonly ConfigDrop[] },
): void {
  for (const { from, to } of found.renamed) logger.info(`config.json: ${from} is now ${to}`);
  for (const { key, reason } of found.dropped) {
    logger.warn(`config.json: ${key} was dropped: ${reason}`);
  }
}

/** why: I5: the line that says where the old file is, once a rewrite has kept it. */
function logBackup(
  logger: Pick<Logger, "info">,
  backup: { readonly path: string; readonly kept: boolean },
): void {
  logger.info(
    backup.kept
      ? `config.json now has the new setting names. ${backup.path} was already there and was kept`
      : `config.json now has the new setting names. The old file is ${backup.path}`,
  );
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
      const { file: raw } = await readConfigWithText(options.filesystem, options.configPath);
      // why: the rows are those of the new names, so the file is read as the loader reads it.
      file = applyConfigChange(raw, { set: {}, unset: [] }, options.layerOptions).file;
      saved = load(raw);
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
      checkChangeKeys(input, options.layerOptions);
    } catch (error: unknown) {
      refuse(error);
    }
    const { changed, checked, removed, migrated, text } = await (async () => {
      try {
        const { file: original, text } = await readConfigWithText(
          options.filesystem,
          options.configPath,
        );
        const {
          file: changed,
          removed,
          migrated,
        } = applyConfigChange(original, input, options.layerOptions);
        const before = migrated.file;
        // why: ADR 0099 §5: the file before and after is compared, so a parent key and a removal are refused as the key itself is.
        const changedOf = (locked: readonly string[]): string | undefined =>
          locked.find(
            (key) =>
              JSON.stringify(valueAt(before, key.split("."))) !==
              JSON.stringify(valueAt(changed, key.split("."))),
          );
        const own = caller.via === "uplink" ? changedOf(GATEWAY_LOCKED_SETTING_KEYS) : undefined;
        if (own !== undefined) {
          throw new DispatchError(
            "FORBIDDEN",
            `${own} is this worker's own say over its gateway. Set it on the worker's machine with simlock config set.`,
          );
        }
        const locked =
          caller.via === "socket" ? undefined : changedOf(Object.keys(MACHINE_ONLY_SETTINGS));
        if (locked !== undefined) {
          throw new DispatchError(
            "FORBIDDEN",
            `${locked} ${MACHINE_ONLY_SETTINGS[locked]}. Set it on the daemon's machine with simlock ${options.role === "gateway" ? "--gateway " : ""}config set.`,
          );
        }
        return {
          changed,
          removed,
          migrated,
          text,
          checked: checkConfigFile(changed, options.layerOptions, { original, keys }),
        };
      } catch (error: unknown) {
        if (!(error instanceof ConfigError)) throw error;
        return refuse(
          new ConfigError(`Invalid config after setting ${keys.join(", ")}: ${messageOf(error)}`),
        );
      }
    })();
    const carried = migrated.renamed.length > 0 || migrated.dropped.length > 0;
    const { backup } = await saveConfigFile(options.filesystem, {
      configPath: options.configPath,
      original: text,
      file: changed,
      carried,
      version: options.version,
    });
    if (carried) {
      logMigrations(options.logger, migrated);
      if (backup !== undefined) logBackup(options.logger, backup);
    }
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
    return { ...answer, removed: removed.slice(0, REMOVED_MAX) };
  };

  // why: ADR 0132 §6: the mode bits first, then the system's answer to opening the file for writing (`isWritable`); root is not special-cased. `stat` follows a link, so the mode read is that of the file the write would replace.
  const locked = async (): Promise<boolean> => {
    const { mode } = await options.filesystem.stat(options.configPath);
    return (
      (mode !== undefined && (mode & 0o200) === 0) ||
      !(await options.filesystem.isWritable(options.configPath))
    );
  };

  // why: I5: what keeps a file from being rewritten is said in one line, and the old names go on being carried over at every start; a copy made before a failed write stays (ADR 0132 §5) and is named.
  const keeps = (reason: string, error?: unknown): void => {
    const backup = (error as { backup?: { path: string; kept: boolean } } | undefined)?.backup;
    // why: a copy that was already there is the first update's and may differ from this file, so only the one this write made is named.
    const where = backup === undefined || backup.kept ? "" : `. The old file is ${backup.path}`;
    options.logger.warn(
      `config.json keeps its old setting names, which are carried over at every start: ${reason}${where}`,
    );
  };

  // why: ADR 0132 §4 to §6. The file is read again here, in the queue, so a change that came first has already written the new names; it is checked as a start checks it, so a file that no longer loads, or holds a key nobody knows, is judged as the daemon would judge it.
  const rewrite = async (): Promise<void> => {
    const { file: original, text } = await readConfigWithText(
      options.filesystem,
      options.configPath,
    );
    const { file, migrated } = applyConfigChange(
      original,
      { set: {}, unset: [] },
      options.layerOptions,
    );
    if (migrated.renamed.length === 0 && migrated.dropped.length === 0) return;
    try {
      load(original);
    } catch (error: unknown) {
      options.logger.warn(`config.json was not rewritten: ${messageOf(error)}`);
      return;
    }
    try {
      if (await locked()) return keeps("it is read-only");
      const { backup } = await saveConfigFile(options.filesystem, {
        configPath: options.configPath,
        original: text,
        file,
        carried: true,
        version: options.version,
      });
      // why: the start said what each old name became, so only where the old file is remains to say.
      if (backup !== undefined) logBackup(options.logger, backup);
    } catch (error: unknown) {
      keeps(errorMessage(error), error);
    }
  };

  const migrate = async (): Promise<void> => {
    try {
      await rewrite();
    } catch (error: unknown) {
      options.logger.warn(`config.json was not rewritten: ${messageOf(error)}`);
    }
    options.logger.debug("config.json was checked for old setting names");
  };

  // why: ADR 0099 §1: one change at a time, so two calls at once each read the file the other wrote.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    get,
    fileProblem: async () => (await get()).fileProblem,
    migrate() {
      const run = queue.then(migrate);
      queue = run;
      return run;
    },
    set(input, caller) {
      const run = queue.then(() => settle(input, caller));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
