import { isMissingPathError, type Filesystem } from "../ports/filesystem/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";

export type UpdaterSupervisor = Pick<ProcessSupervisor, "isAlive" | "commandLine">;

const UPDATER_ENTRY = /[\\/]updater[\\/]main\.js(?: |$)/;

/** why: the file of a crashed updater stays behind, so it counts only while its pid is an updater; a pid whose command line cannot be read may be one. */
export async function isUpdater(supervisor: UpdaterSupervisor, pid: number): Promise<boolean> {
  if (!supervisor.isAlive(pid)) return false;
  const line = await supervisor.commandLine(pid);
  // why: `ps` prints nothing for a process that ended just after it was found alive.
  return line === undefined ? supervisor.isAlive(pid) : UPDATER_ENTRY.test(line);
}

export async function readIfThere(
  filesystem: Filesystem,
  path: string,
): Promise<string | undefined> {
  try {
    return await filesystem.readFile(path);
  } catch (error: unknown) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}
