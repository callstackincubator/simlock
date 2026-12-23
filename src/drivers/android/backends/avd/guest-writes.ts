import type { Logger } from "../../../../ports/logging/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import type { AdbTools } from "./adb-tools.js";

/** why: how long the whole wait for Android's own report of its writes lasts, all files and commands together. The maintainer chose 60 s over the triage's 30 s, to leave a slow guest room (#2749). */
const GUEST_WRITE_LIMIT_MS = 60_000;
/** why: how long putting the changes back may take after the wait ended, so a guest that answers nothing delays the save by this much more and no further. */
const GUEST_UNDO_LIMIT_MS = 5_000;
const GUEST_WRITE_POLL_MS = 500;
const COMMAND_TIMEOUT_MS = 30_000;
/** why: exported for the slow lane, which reads it on a copy to see that no save left it behind. */
export const SAVE_MARKER = "simlock_save_marker";
const SHELL_PACKAGE = "com.android.shell";

type Command = readonly string[];

export interface GuestFlush {
  readonly changes: readonly Command[];
  readonly file: string;
  /** why: what puts these changes back, which the save owes from before the first of them runs until `repays` names the same key. */
  readonly owes?: { readonly key: string; readonly undo: readonly Command[] };
  readonly repays?: string;
}

/**
 * why: each marker change makes Android write the whole file it belongs to, and says so in the event log
 * as `commit_sys_config_file` with the file's name, so the report of a marker's write proves every earlier
 * change in that file is on the disk. The names are `SettingsState`'s (global 0, system 1, secure 2) and
 * `package-user-0` for an app's enabled state. `marker` is the value put: a save that finds the previous
 * one's marker left on the device must still change it, as a put of the value already there writes nothing.
 */
export function guestFlushes(marker: string): readonly GuestFlush[] {
  return [
    ...[
      ["global", 0],
      ["system", 1],
      ["secure", 2],
    ].flatMap(([namespace, index]) => [
      {
        changes: [["settings", "put", String(namespace), SAVE_MARKER, marker]],
        file: `settings-${index}-0`,
        owes: {
          key: String(namespace),
          undo: [["settings", "delete", String(namespace), SAVE_MARKER]],
        },
      },
      {
        changes: [["settings", "delete", String(namespace), SAVE_MARKER]],
        file: `settings-${index}-0`,
        repays: String(namespace),
      },
    ]),
    {
      changes: [
        ["pm", "enable", SHELL_PACKAGE],
        ["pm", "default-state", SHELL_PACKAGE],
      ],
      file: "package-user-0",
      owes: { key: "pm", undo: [["pm", "default-state", SHELL_PACKAGE]] },
      repays: "pm",
    },
  ];
}

class LimitReached extends Error {}

/**
 * why: Android answers `settings put` and `pm disable` from memory and writes the file 0.2 s to 10 s later,
 * which neither `sync` nor `reboot -p` waits for, so a save made at once loses the change (#2749, #2782).
 * A marker change per file and a wait for Android's report of that file's write puts everything before it
 * on the disk. One limit of 60 s runs from the first command and bounds every command and wait after it, so
 * a guest that reports each file late still costs the save no more than that. When the limit passes, a
 * guest reports nothing, or a command is refused, it warns and the save goes on: it did before, and a device
 * with no such log must still be savable. The marker and the app's enabled state are put back on every way
 * out, best effort and within 5 s more, so none is left in the saved baseline.
 * `proveOwn` runs before each change and before what is put back: the emulator may go during the wait and
 * another take its port, and a change by serial would then land on that one. Its refusal stops the save.
 */
export async function waitForGuestWrites(
  tools: AdbTools,
  adb: string,
  serial: string,
  logger: Logger | undefined,
  proveOwn: () => Promise<void>,
): Promise<void> {
  const run = (args: Command, timeoutMs: number) =>
    tools.runOrThrow(adb, ["-s", serial, ...args], { timeoutMs });
  let refusal: { readonly error: unknown } | undefined;
  const stopUnlessOwn = () =>
    proveOwn().catch((error: unknown) => {
      refusal = { error };
      throw error;
    });
  const owed = new Map<string, { readonly file: string; readonly undo: readonly Command[] }>();
  const within = boundedBy(tools, run, tools.now() + GUEST_WRITE_LIMIT_MS);
  let waitingFor = "";
  try {
    for (const flush of guestFlushes(String(tools.now()))) {
      waitingFor = flush.file;
      await stopUnlessOwn();
      await within(["logcat", "-b", "events", "-c"]);
      if (flush.owes !== undefined) {
        owed.set(flush.owes.key, { file: flush.file, undo: flush.owes.undo });
      }
      for (const change of flush.changes) await within(["shell", ...change]);
      if (!(await reported(tools, within, flush.file, within.deadline))) throw new LimitReached();
      // why: repaid only once it is on the disk, so a limit that passes first leaves the put-back its own time to wait for the write.
      if (flush.repays !== undefined) owed.delete(flush.repays);
    }
  } catch (error: unknown) {
    if (refusal !== undefined) throw refusal.error;
    logger?.warn(
      error instanceof LimitReached
        ? `Android did not report writing ${waitingFor} within ${GUEST_WRITE_LIMIT_MS / 1000} s; a change made just before the save may be lost`
        : `could not wait for Android to write its settings before the save: ${errorMessage(error)}`,
    );
  }
  // why: what is owed was changed on this device's emulator, so none of it is put back on another.
  if (owed.size === 0) return;
  await proveOwn();
  await putBack(tools, run, owed, logger);
}

function boundedBy(
  tools: AdbTools,
  run: (args: Command, timeoutMs: number) => Promise<{ readonly stdout: string }>,
  deadline: number,
) {
  return Object.assign(
    async (args: Command) => {
      const left = deadline - tools.now();
      if (left <= 0) throw new LimitReached();
      return run(args, Math.min(COMMAND_TIMEOUT_MS, left));
    },
    { deadline },
  );
}

async function putBack(
  tools: AdbTools,
  run: (args: Command, timeoutMs: number) => Promise<{ readonly stdout: string }>,
  owed: ReadonlyMap<string, { readonly file: string; readonly undo: readonly Command[] }>,
  logger: Logger | undefined,
): Promise<void> {
  const within = boundedBy(tools, run, tools.now() + GUEST_UNDO_LIMIT_MS);
  for (const [key, { file, undo }] of owed) {
    // why: the clear only keeps an older report from ending the wait below early, so its failure may not skip the undo.
    const cleared = await within(["logcat", "-b", "events", "-c"]).then(
      () => true,
      () => false,
    );
    try {
      for (const command of undo) await within(["shell", ...command]);
    } catch (error: unknown) {
      logger?.warn(
        `could not put back what the save changed in ${key} before it: ${errorMessage(error)}`,
      );
      continue;
    }
    if (!cleared) {
      // why: the log still holds the report of the change being undone, so only the time left tells anything.
      await tools.delay(Math.max(0, within.deadline - tools.now()));
      continue;
    }
    // why: the report only tells the file is on the disk; an unanswered log read or a limit passed leaves the change made.
    await reported(tools, within, file, within.deadline).catch(() => false);
  }
}

async function reported(
  tools: AdbTools,
  within: (args: Command) => Promise<{ readonly stdout: string }>,
  file: string,
  deadline: number,
): Promise<boolean> {
  while (true) {
    const log = await within([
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
    const left = deadline - tools.now();
    if (left <= 0) return false;
    await tools.delay(Math.min(GUEST_WRITE_POLL_MS, left));
  }
}
