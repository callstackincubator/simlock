import type { Logger } from "../../ports/logging/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import type { AdbTools } from "./adb-tools.js";

/** why: how long one wait for Android's own report of a write lasts: its app-state timer is 10 s, so a guest that reports nothing for three times that is taken as unable to (#2749). */
export const GUEST_WRITE_LIMIT_MS = 30_000;
const GUEST_WRITE_POLL_MS = 500;
const COMMAND_TIMEOUT_MS = 30_000;
const MARKER = "simlock_save_marker";
const SHELL_PACKAGE = "com.android.shell";

/**
 * why: each marker change makes Android write the whole file it belongs to, and says so in the event log
 * as `commit_sys_config_file` with the file's name, so the report of a marker's write proves every earlier
 * change in that file is on the disk. The names are `SettingsState`'s (global 0, system 1, secure 2) and
 * `package-user-0` for an app's enabled state.
 */
export const GUEST_FLUSHES: readonly {
  readonly changes: readonly (readonly string[])[];
  readonly file: string;
}[] = [
  ...[
    ["global", 0],
    ["system", 1],
    ["secure", 2],
  ].flatMap(([namespace, index]) => [
    { changes: [["settings", "put", String(namespace), MARKER, "1"]], file: `settings-${index}-0` },
    { changes: [["settings", "delete", String(namespace), MARKER]], file: `settings-${index}-0` },
  ]),
  {
    changes: [
      ["pm", "enable", SHELL_PACKAGE],
      ["pm", "default-state", SHELL_PACKAGE],
    ],
    file: "package-user-0",
  },
];

/**
 * why: Android answers `settings put` and `pm disable` from memory and writes the file 0.2 s to 10 s later,
 * which neither `sync` nor `reboot -p` waits for, so a save made at once loses the change (#2749, #2782).
 * A marker change per file and a wait for Android's report of that file's write puts everything before it
 * on the disk. A guest that reports nothing within the limit, or a command it refuses, is warned about and
 * the save goes on: it did before, and a device with no such log must still be savable.
 */
export async function waitForGuestWrites(
  tools: AdbTools,
  adb: string,
  serial: string,
  logger: Logger | undefined,
): Promise<void> {
  const shell = (args: readonly string[], timeoutMs = COMMAND_TIMEOUT_MS) =>
    tools.runOrThrow(adb, ["-s", serial, ...args], { timeoutMs });
  try {
    for (const { changes, file } of GUEST_FLUSHES) {
      await shell(["logcat", "-b", "events", "-c"]);
      for (const change of changes) await shell(["shell", ...change]);
      if (!(await reported(tools, shell, file))) {
        logger?.warn(
          `Android did not report writing ${file} within ${GUEST_WRITE_LIMIT_MS / 1000} s; a change made just before the save may be lost`,
        );
        // why: a guest that reports one file's write late or never will not report the next, so the save waits 30 s in all, not 30 s per file.
        return;
      }
    }
  } catch (error: unknown) {
    logger?.warn(
      `could not wait for Android to write its settings before the save: ${errorMessage(error)}`,
    );
  }
}

async function reported(
  tools: AdbTools,
  shell: (args: readonly string[]) => Promise<{ readonly stdout: string }>,
  file: string,
): Promise<boolean> {
  const startedAt = tools.now();
  while (true) {
    const log = await shell([
      "logcat",
      "-b",
      "events",
      "-d",
      "-v",
      "raw",
      "-s",
      "commit_sys_config_file",
    ]);
    if (log.stdout.includes(file)) return true;
    if (tools.now() - startedAt >= GUEST_WRITE_LIMIT_MS) return false;
    await tools.delay(GUEST_WRITE_POLL_MS);
  }
}
