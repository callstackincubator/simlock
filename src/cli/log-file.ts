import type { Filesystem } from "../ports/filesystem/index.js";

export async function readLogFile(filesystem: Filesystem, logPath: string): Promise<string> {
  const rotatedPath = `${logPath}.1`;
  const segments: string[] = [];
  if (await filesystem.exists(rotatedPath)) {
    segments.push(await filesystem.readFile(rotatedPath));
  }
  try {
    segments.push(await filesystem.readFile(logPath));
  } catch (error: unknown) {
    // why: this file is on the router's list that imports no component for a value, so the ports' isMissingPathError cannot be imported here
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  return segments.join("");
}
