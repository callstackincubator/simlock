// why: every change the CLI makes to `config.json` goes one way, so `config set` and `setup` are
// checked, carried over and refused alike.
import { isSimlockError } from "../contract/errors/index.js";
import type { ConfigChange } from "../core/config/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { ConfigError } from "../shared/validation/index.js";
import { callRunningDaemon } from "./daemon-call.js";
import { UsageError } from "./errors.js";
import type { CommandContext } from "./tree.js";

type Environment = CommandContext["environment"];

const keysOf = ({ set, unset }: ConfigChange): readonly string[] => [...Object.keys(set), ...unset];

/** why: one change is one write, by the running daemon or, with none, by this command. `live` is whether the running daemon already uses it. */
export async function changeConfig(
  context: CommandContext,
  change: ConfigChange,
  lost: { readonly timeout: string; readonly closed: string },
): Promise<{ readonly live: boolean }> {
  const { environment } = context;
  const { checkChangeKeys } = await import("../core/config/index.js");
  try {
    checkChangeKeys(change, await environment.configMigrationEntries());
  } catch (error: unknown) {
    if (error instanceof ConfigError) throw new UsageError(error.message);
    throw error;
  }
  const answer = await changeThroughDaemon(context, change, lost);
  if (answer !== undefined) {
    reportRemoved(environment, answer.removed);
    return { live: answer.live };
  }
  await changeFile(environment, change);
  return { live: false };
}

/** why: ADR 0099 §1: with a daemon running only it writes the file; none running (no endpoint) leaves the write to the CLI, and any other failure is the command's. The file is never written when the daemon did not answer. */
async function changeThroughDaemon(
  context: CommandContext,
  change: ConfigChange,
  lost: { readonly timeout: string; readonly closed: string },
): Promise<{ readonly live: boolean; readonly removed: readonly string[] } | undefined> {
  try {
    return await callRunningDaemon(context, lost, async (client) => {
      const { removed, rows } = await client.setSettings({
        set: change.set,
        unset: [...change.unset],
      });
      const { isLiveChange } = await import("../core/config/index.js");
      return { live: isLiveChange(keysOf(change), rows), removed };
    });
  } catch (error: unknown) {
    if (isSimlockError(error) && error.code === "BAD_REQUEST") throw new UsageError(error.message);
    throw error;
  }
}

async function changeFile(environment: Environment, change: ConfigChange): Promise<void> {
  const { applyConfigChange } = await import("../core/config/index.js");
  const entries = await environment.configMigrationEntries();
  const keys = keysOf(change);
  // why: a file that is not JSON or not an object is refused as the daemon's `settings.set` refuses it, so the exit code is the same with or without a daemon; a read that fails on the disk is not.
  const refuse = (error: unknown): never => {
    if (error instanceof ConfigError && error.message.startsWith("Invalid config after setting")) {
      throw new UsageError(error.message);
    }
    throw new UsageError(`Invalid config after setting ${keys.join(", ")}: ${errorMessage(error)}`);
  };
  const {
    file: config,
    migrated,
    original,
  } = await (async () => {
    try {
      const original = await environment.readConfigFile();
      return { ...applyConfigChange(original, change, entries), original };
    } catch (error: unknown) {
      if (error instanceof ConfigError) return refuse(error);
      throw error;
    }
  })();
  try {
    await environment.validateConfig(config, { original, keys });
  } catch (error: unknown) {
    refuse(error);
  }
  const carried = migrated.renamed.length > 0 || migrated.dropped.length > 0;
  const saved = await environment.writeConfigFile(config, { carried });
  reportCarried(environment, migrated, saved ?? {});
}

// why: I8: with no daemon no log is written, so stderr says what the log would have.
function reportCarried(
  environment: Environment,
  migrated: {
    readonly renamed: readonly { readonly from: string; readonly to: string }[];
    readonly dropped: readonly { readonly key: string; readonly reason: string }[];
  },
  saved: { readonly backup?: { readonly path: string; readonly kept: boolean } },
) {
  for (const { from, to } of migrated.renamed) {
    environment.stderr.write(`${from} is now ${to} in ${environment.configPath}.\n`);
  }
  for (const { key, reason } of migrated.dropped) {
    environment.stderr.write(`Removed ${key} from ${environment.configPath}: ${reason}.\n`);
  }
  if (saved.backup !== undefined) {
    environment.stderr.write(
      saved.backup.kept
        ? `${saved.backup.path} was already there and was kept.\n`
        : `The old file is ${saved.backup.path}.\n`,
    );
  }
}

function reportRemoved(environment: Environment, removed: readonly string[]) {
  for (const key of removed) {
    environment.stderr.write(
      `Removed ${key} from ${environment.configPath}: it is no longer used.\n`,
    );
  }
}
