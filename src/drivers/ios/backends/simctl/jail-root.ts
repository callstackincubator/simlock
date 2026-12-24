import { topmost, type ProcessEntry } from "../../../../ports/supervision/index.js";

/** why: the processes whose command names a simulator's folder and `launchd_sim`; only one of them can be its root, and a tenant may start more by that name. */
export function rootCandidates(
  entries: readonly ProcessEntry[],
  deviceFolder: string,
): readonly number[] {
  return entries
    .filter(
      (entry) => entry.command.includes("launchd_sim") && entry.command.includes(deviceFolder),
    )
    .map((entry) => entry.pid);
}

/** why: the simulator's root is the `launchd_sim` of its folder under no other such process; the rest of the candidates are tenants' decoys. */
export function topmostRoot(
  entries: readonly ProcessEntry[],
  deviceFolder: string,
): number | undefined {
  const candidates = rootCandidates(entries, deviceFolder);
  return topmost(
    entries.filter((entry) => candidates.includes(entry.pid)),
    entries,
  );
}

/** why: the program of each pid in `lsof -a -d txt -Fpn` output: the first `n` line after `ftxt`. */
export function programsOf(lsofOutput: string): ReadonlyMap<number, string> {
  const programs = new Map<number, string>();
  let pid: number | undefined;
  let text = false;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      text = false;
    } else if (line === "ftxt") {
      text = true;
    } else if (line.startsWith("n") && text && pid !== undefined && !programs.has(pid)) {
      programs.set(pid, line.slice(1));
    }
  }
  return programs;
}
