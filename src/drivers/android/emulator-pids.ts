import type { ProcessEntry, ProcessTable } from "../../ports/supervision/index.js";

/** why: `qemu-system … -port <port>` is the process that holds an emulator's disks; its console wrapper and other emulators' processes are not. The `(?!\d)` keeps port 5586 from matching 55860. */
export function emulatorPidsOnPort(
  processes: readonly ProcessEntry[],
  port: number,
): readonly number[] {
  return processes
    .filter(
      (entry) =>
        /qemu-system/.test(entry.command) &&
        new RegExp(`-port ${String(port)}(?!\\d)`).test(entry.command),
    )
    .map((entry) => entry.pid);
}

/** why: a table that is not given, or no pid watched, leaves adb alone; a read that fails counts as running, since a disk may still be held. */
export async function anyRunning(
  table: ProcessTable | undefined,
  watched: readonly number[] | undefined,
): Promise<boolean> {
  if (watched === undefined || watched.length === 0 || table === undefined) return false;
  const processes = await table.list().catch(() => undefined);
  return processes === undefined || processes.some((entry) => watched.includes(entry.pid));
}
