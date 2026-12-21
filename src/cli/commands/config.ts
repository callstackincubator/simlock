import { connectDaemonClient } from "../connect.js";
import { callRunningDaemon } from "../daemon-call.js";
import {
  commandArgs,
  isHelp,
  requiredPositional,
  subcommand,
  UsageError,
  writeResult,
} from "../args.js";
import type { CommandContext } from "../tree.js";
import { isSimlockError } from "../../contract/errors/index.js";
import { ConfigError } from "../../shared/validation/index.js";
import { errorMessage } from "../../shared/error-message/index.js";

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
    if (value === undefined)
      throw new UsageError(
        `No value for ${key}: it is not set and has no default, or it is not a config key`,
      );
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
    const { applyConfigChange, checkChangeKeys } = await import("../../core/config/index.js");
    try {
      checkChangeKeys([key]);
    } catch (error: unknown) {
      if (error instanceof ConfigError) throw new UsageError(error.message);
      throw error;
    }
    const answer = await setThroughDaemon(context, key, value);
    if (answer !== undefined) {
      reportRemoved(environment, answer.removed);
      environment.stdout.write(
        `Updated ${key} in ${environment.configPath}; ${answer.live ? "applied now" : "takes effect on daemon restart"}.\n`,
      );
      return 0;
    }
    // why: a file that is not JSON or not an object is refused as the daemon's `settings.set` refuses it, so the exit code is the same with or without a daemon; a read that fails on the disk is not.
    const refuse = (error: unknown): never => {
      throw new UsageError(`Invalid config after setting ${key}: ${errorMessage(error)}`);
    };
    const { file: config, removed } = await (async () => {
      try {
        return applyConfigChange(await environment.readConfigFile(), {
          set: { [key]: value },
          unset: [],
        });
      } catch (error: unknown) {
        if (error instanceof ConfigError) return refuse(error);
        throw error;
      }
    })();
    try {
      await environment.validateConfig(config);
    } catch (error: unknown) {
      refuse(error);
    }
    await environment.writeConfigFile(config);
    reportRemoved(environment, removed);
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

const MAY_STILL_BE_MADE =
  "The change may still be made: read it with simlock config get, or run the command again.";
const LOST_MESSAGES = {
  timeout: `The daemon did not answer in 30 s. ${MAY_STILL_BE_MADE}`,
  closed: `The daemon closed the connection. ${MAY_STILL_BE_MADE}`,
};

/** why: ADR 0099 §1: with a daemon running only it writes the file; none running (no endpoint) leaves the write to the CLI, and any other failure is the command's. The file is never written when the daemon did not answer. */
async function setThroughDaemon(
  context: CommandContext,
  key: string,
  value: unknown,
): Promise<{ readonly live: boolean; readonly removed: readonly string[] } | undefined> {
  try {
    return await callRunningDaemon(context, LOST_MESSAGES, async (client) => {
      const { removed, rows } = await client.setSettings({ set: { [key]: value }, unset: [] });
      const { isLiveChange } = await import("../../core/config/index.js");
      return { live: isLiveChange([key], rows), removed };
    });
  } catch (error: unknown) {
    if (isSimlockError(error) && error.code === "BAD_REQUEST") throw new UsageError(error.message);
    throw error;
  }
}

function reportRemoved(environment: CommandContext["environment"], removed: readonly string[]) {
  for (const key of removed) {
    environment.stderr.write(
      `Removed ${key} from ${environment.configPath}: it is no longer used.\n`,
    );
  }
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
