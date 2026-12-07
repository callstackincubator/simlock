import type { ProcessEntry } from "../ports/supervision/index.js";

export interface IdleWatchOptions {
  /** why: finds the tree's root in a process table read; the driver knows which process that is. */
  readonly root: (processes: readonly ProcessEntry[]) => ProcessEntry | undefined;
  /** why: the CPU, in cores, under which the tree counts as quiet. */
  readonly idleCores: number;
  /** why: when the booted tree became ready; the cap counts from here. */
  readonly readyAt: number;
  readonly windowMs?: number;
  readonly capAfterReadyMs?: number;
  /** why: ADR 0107 §2 and §3: the driver's own signal of work; with one, the tree is idle only while it is quiet too. */
  readonly signal?: SignalPollOptions;
}

export type IdleState = "busy" | "idle" | "cap";

interface Sample {
  readonly at: number;
  readonly cpuSeconds: number;
}

/** why: ADR 0107 §2 and §3: the span the tree's CPU is averaged over, and the span a driver's own signal must stay quiet. */
const IDLE_WINDOW_MS = 30_000;
const CAP_AFTER_READY_MS = 900_000;

/**
 * why: a booted tree is settled once it has stopped working, not after a fixed wait. Cumulative CPU
 * of the root and its descendants, read from the process table, tells when: the cores it used over
 * the last window are the CPU it added divided by the time. A process that exits keeps the largest
 * time read for it, so its work never subtracts.
 */
export class IdleWatch {
  readonly #windowMs: number;
  readonly #capAfterReadyMs: number;
  readonly #peak = new Map<number, number>();
  #samples: Sample[] = [];
  readonly #signal: SignalPoll | undefined;
  #rootFound = false;

  constructor(private readonly options: IdleWatchOptions) {
    this.#windowMs = options.windowMs ?? IDLE_WINDOW_MS;
    this.#capAfterReadyMs = options.capAfterReadyMs ?? CAP_AFTER_READY_MS;
    this.#signal = options.signal === undefined ? undefined : new SignalPoll(options.signal);
  }

  /** why: every step of a wait calls this beside `observe`; the signal is read only when its last reading is old enough. */
  async readSignal(now: number): Promise<void> {
    await this.#signal?.poll(now);
  }

  observe(processes: readonly ProcessEntry[], now: number): void {
    const root = this.options.root(processes);
    this.#rootFound = root !== undefined;
    if (root === undefined) return;
    for (const entry of descendants(root, processes)) {
      this.#peak.set(entry.pid, Math.max(this.#peak.get(entry.pid) ?? 0, entry.cpuSeconds));
    }
    let cpuSeconds = 0;
    for (const peak of this.#peak.values()) cpuSeconds += peak;
    this.#samples.push({ at: now, cpuSeconds });
    // why: keep the newest sample at or before the window's start, the baseline, and everything after it.
    const start = now - this.#windowMs;
    const baseline = this.#samples.findLastIndex((sample) => sample.at <= start);
    if (baseline > 0) this.#samples = this.#samples.slice(baseline);
  }

  state(now: number): IdleState {
    const sinceReady = now - this.options.readyAt;
    if (sinceReady >= this.#capAfterReadyMs) return "cap";
    if (!this.#rootFound) return "busy";
    const latest = this.#samples.at(-1);
    if (latest === undefined || latest.at <= now - this.#windowMs) return "busy";
    const baseline = this.#samples.findLast((sample) => sample.at <= latest.at - this.#windowMs);
    if (baseline === undefined) return "busy";
    const cores = (latest.cpuSeconds - baseline.cpuSeconds) / ((latest.at - baseline.at) / 1_000);
    if (cores >= this.options.idleCores) return "busy";
    return this.#signal?.quiet(now) === false ? "busy" : "idle";
  }
}

/** why: one reading of a driver's signal: it showed work, it showed none, or it could not be taken. */
export type SignalReading = "work" | "none" | { readonly unread: string };

export interface SignalPollOptions {
  readonly everyMs: number;
  readonly read: () => Promise<SignalReading>;
  /** why: true when a reading that could not be taken may hide work, so it counts as work; false when it is no reading at all. */
  readonly unreadIsWork: boolean;
  /** why: called once, with the first reading that could not be taken. */
  readonly onUnread: (reason: string) => void;
}

/**
 * why: ADR 0107 §2 and §3: a driver's signal of work (a new launchd job, a running job) is read
 * beside the CPU samples, no sooner than `everyMs` after the reading before, and counts as quiet
 * once no reading has shown work for 30 s. The span counts from the first reading, so a wait that
 * has read nothing yet is never quiet.
 */
export class SignalPoll {
  #readAt: number | undefined;
  #lastWorkAt: number | undefined;
  #reported = false;

  constructor(private readonly options: SignalPollOptions) {}

  /** why: every step of a wait calls this; it reads only when the reading before is old enough. */
  async poll(now: number): Promise<void> {
    if (this.#readAt !== undefined && now - this.#readAt < this.options.everyMs) return;
    this.#readAt = now;
    const reading = await this.options.read();
    if (reading === "none") {
      // why: a reading that showed no work starts the span only when it is the first.
      this.#lastWorkAt ??= now;
      return;
    }
    if (reading === "work" || this.options.unreadIsWork) this.#lastWorkAt = now;
    if (reading === "work" || this.#reported) return;
    this.#reported = true;
    this.options.onUnread(reading.unread);
  }

  quiet(now: number): boolean {
    return this.#lastWorkAt !== undefined && now - this.#lastWorkAt >= IDLE_WINDOW_MS;
  }
}

function descendants(root: ProcessEntry, processes: readonly ProcessEntry[]): ProcessEntry[] {
  const found = new Map<number, ProcessEntry>([[root.pid, root]]);
  let grew = true;
  while (grew) {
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
