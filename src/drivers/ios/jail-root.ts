import { descendants, type ProcessEntry } from "../../ports/supervision/index.js";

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

/** why: the one candidate under no other candidate is a simulator's root; two unrelated candidates leave it unknown, since a tenant may start a process by that name. */
export function topmostRoot(
  entries: readonly ProcessEntry[],
  deviceFolder: string,
): number | undefined {
  const candidates = rootCandidates(entries, deviceFolder);
  const tops = entries.filter(
    (entry) =>
      candidates.includes(entry.pid) &&
      !entries.some(
        (other) =>
          candidates.includes(other.pid) &&
          other.pid !== entry.pid &&
          descendants(other, entries).some((below) => below.pid === entry.pid),
      ),
  );
  return tops.length === 1 ? tops[0]?.pid : undefined;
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

/** why: every live process under `root`, however deep, in the order passes over `entries` find them. */
export function descendantsOf(entries: readonly ProcessEntry[], root: number): readonly number[] {
  const found = new Set<number>([root]);
  for (let grown = true; grown;) {
    grown = false;
    for (const entry of entries) {
      if (found.has(entry.ppid) && !found.has(entry.pid)) {
        found.add(entry.pid);
        grown = true;
      }
    }
  }
  found.delete(root);
  return [...found];
}
