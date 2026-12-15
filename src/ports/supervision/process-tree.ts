import type { ProcessEntry } from "./process-table.js";

/** why: the process at `root` and everything it started, however deep, in one listing. */
export function descendants(
  root: ProcessEntry,
  processes: readonly ProcessEntry[],
): ProcessEntry[] {
  const found = new Map<number, ProcessEntry>([[root.pid, root]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of processes) {
      if (!found.has(entry.pid) && found.has(entry.ppid)) {
        found.set(entry.pid, entry);
        grew = true;
      }
    }
  }
  return [...found.values()];
}

/** why: a process that ends takes its CPU time out of every later listing, so the sum keeps the largest time seen of each pid. */
export class PeakCpu {
  readonly #peaks = new Map<number, number>();

  add(entries: readonly ProcessEntry[]): void {
    for (const entry of entries) {
      this.#peaks.set(entry.pid, Math.max(this.#peaks.get(entry.pid) ?? 0, entry.cpuSeconds));
    }
  }

  total(): number {
    let seconds = 0;
    for (const peak of this.#peaks.values()) seconds += peak;
    return seconds;
  }
}
