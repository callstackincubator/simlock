import { connectDaemonClient } from "../connect.js";
import {
  commandArgs,
  isHelp,
  requiredPositional,
  subcommand,
  UsageError,
  writeResult,
} from "../args.js";
import type { CommandContext } from "../tree.js";
import { isSimlockError } from "../../contract/index.js";
import { errorMessage } from "../../shared/index.js";

const SECRET_FLAG = { "show-secrets": { type: "boolean" } } as const;

// fallow-ignore-next-line complexity -- config subcommand parsing is a single CLI boundary.
async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token } = context;
  const { command, flagArgs } = subcommand(argv, context.path);
  if (command === undefined || command === "--show-secrets") {
    const values = commandArgs(argv, SECRET_FLAG);
    const [word] = values.positionals;
    if (word !== undefined) throw new UsageError(`Unknown config command: ${word}`);
    const client = await connectDaemonClient(environment, token);
    try {
      writeResult(
        (value) => environment.stdout.write(value),
        await client.getConfig({ showSecrets: values["show-secrets"] === true }),
      );
      return 0;
    } finally {
      await client.close();
    }
  }
  if (command === "get") {
    const values = commandArgs(flagArgs, SECRET_FLAG);
    const key = requiredPositional(values.positionals, "key");
    const client = await connectDaemonClient(environment, token);
    let config: Record<string, unknown>;
    try {
      config = await client.getConfig({ showSecrets: values["show-secrets"] === true });
    } finally {
      await client.close();
    }
    const value = readConfigValue(config, key);
    if (value === undefined) throw new UsageError(`Unknown config key: ${key}`);
    writeResult((value) => environment.stdout.write(value), value);
    return 0;
  }
  if (command === "set") {
    const values = commandArgs(flagArgs, {});
    const [key, rawValue, ...extra] = values.positionals;
    if (key === undefined || rawValue === undefined || extra.length > 0)
      throw new UsageError("Usage: simlock config set <key> <value>");
    const value = parseConfigValue(rawValue);
    if (value === null) {
      throw new UsageError(`Cannot set ${key} to null: a setting is set to a value`);
    }
    const { applyConfigChange, checkChangeKeys, ConfigError } = await import("../../core/index.js");
    try {
      checkChangeKeys([key]);
    } catch (error: unknown) {
      if (error instanceof ConfigError) throw new UsageError(error.message);
      throw error;
    }
    const answer = await setThroughDaemon(context, key, value);
    if (answer !== undefined) {
      for (const removed of answer.removed) {
        environment.stderr.write(
          `Removed ${removed} from ${environment.configPath}: it is no longer used.\n`,
        );
      }
      environment.stdout.write(
        `Updated ${key} in ${environment.configPath}; ${answer.live ? "applied now" : "takes effect on daemon restart"}.\n`,
      );
      return 0;
    }
    const read = await environment.readConfigFile();
    const removedRetiredKey = dropRetiredEventLogKey(read);
    const config = applyConfigChange(read, { set: { [key]: value }, unset: [] });
    try {
      await environment.validateConfig(config);
    } catch (error: unknown) {
      throw new UsageError(`Invalid config after setting ${key}: ${errorMessage(error)}`);
    }
    await environment.writeConfigFile(config);
    if (removedRetiredKey) {
      environment.stderr.write(
        `Removed eventLog.rotateBytes from ${environment.configPath}: it is no longer used.\n`,
      );
    }
    environment.stdout.write(
      `Updated ${key} in ${environment.configPath}; takes effect on daemon restart.\n`,
    );
    return 0;
  }
  if (isHelp(command)) {
    environment.stdout.write(
      "Usage: simlock config [--show-secrets] | config get <key> [--show-secrets] | config set <key> <value>\n",
    );
    return 0;
  }
  throw new UsageError(`Unknown config command: ${String(command)}`);
}

/** why: ADR 0099 §1: with a daemon running only it writes the file; none running (no endpoint) leaves the write to the CLI, and any other failure is the command's. */
async function setThroughDaemon(
  { environment, token }: CommandContext,
  key: string,
  value: unknown,
): Promise<{ readonly live: boolean; readonly removed: readonly string[] } | undefined> {
  let client;
  try {
    client = await connectDaemonClient(environment, token, { launch: false });
  } catch (error: unknown) {
    if (await environment.isDaemonAbsent(error)) return undefined;
    throw error;
  }
  try {
    const { removed, rows } = await client.setSettings({ set: { [key]: value }, unset: [] });
    const { isLiveChange } = await import("../../core/index.js");
    return { live: isLiveChange([key], rows), removed };
  } catch (error: unknown) {
    if (isSimlockError(error) && error.code === "BAD_REQUEST") throw new UsageError(error.message);
    throw error;
  } finally {
    await client.close();
  }
}

function dropRetiredEventLogKey(config: Record<string, unknown>): boolean {
  const eventLog = config.eventLog;
  if (typeof eventLog !== "object" || eventLog === null || !("rotateBytes" in eventLog)) {
    return false;
  }
  delete (eventLog as Record<string, unknown>).rotateBytes;
  return true;
}

function readConfigValue(value: Record<string, unknown>, key: string): unknown {
  let current: unknown = value;
  for (const segment of key.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function parseConfigValue(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export { run };
