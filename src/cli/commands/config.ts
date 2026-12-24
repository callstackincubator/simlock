import { connectDaemonClient } from "../connect.js";
import { changeConfig } from "../config-write.js";
import {
  commandArgs,
  isHelp,
  requiredPositional,
  subcommand,
  UsageError,
  writeResult,
} from "../args.js";
import { followUp } from "../follow-up.js";
import type { CommandContext } from "../tree.js";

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
    const change = { set: { [key]: value }, unset: [] };
    const { live } = await changeConfig(context, change, lostMessages(context, key));
    environment.stdout.write(
      `Updated ${key} in ${environment.configPath}; ${live ? "applied now" : "takes effect on daemon restart"}.\n`,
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

function lostMessages(context: CommandContext, key: string): { timeout: string; closed: string } {
  const mayStillBeMade = `The change may still be made: read it with ${followUp(context, `config get ${key}`)}, or run the command again.`;
  return {
    timeout: `The daemon did not answer in 30 s. ${mayStillBeMade}`,
    closed: `The daemon closed the connection. ${mayStillBeMade}`,
  };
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
