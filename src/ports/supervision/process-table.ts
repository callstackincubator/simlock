import type { ProcessRunner } from "../process/index.js";

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  /** why: the process's cumulative CPU time (user plus system), in seconds. */
  readonly cpuSeconds: number;
  readonly command: string;
}

export interface ProcessTableListOptions {
  /** why: one short try instead of the patient read, for a caller that dates the reading (a late one would misstate CPU over time) or that takes no answer as no evidence. It bounds a starved read, not one the kernel holds: that one ends only with the hold, whatever the limit (#2925). */
  readonly quick?: boolean;
}

export interface ProcessTable {
  /** why: every process on the host; a table that could not be read throws, so the caller never takes it for an empty one. */
  list(options?: ProcessTableListOptions): Promise<readonly ProcessEntry[]>;
}

class ProcessTableReadError extends Error {
  constructor(message: string) {
    super(`could not read the process table: ${message}`);
    this.name = "ProcessTableReadError";
  }
}

export interface NodeProcessTableOptions {
  readonly platform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
}

const PS_ARGS = ["-axo", "pid=,ppid=,time=,command="];
// why: a Mac booting simulators starves one read for 15 s, and can hold every running `ps` in the kernel for two minutes; a held one ends only with the hold, so the second try starts on a table that reads again (#2925).
const PS_TRIES_MS = [30_000, 30_000];
const PS_QUICK_TRIES_MS = [5_000];
// why: Win32_Process reports kernel and user time in 100-nanosecond units; the query prints one `pid ppid time command` line each.
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $([long]$_.KernelModeTime + [long]$_.UserModeTime) $($_.CommandLine)\" }",
];
const POWERSHELL_TRIES_MS = [15_000];
const HUNDRED_NANOSECONDS_PER_SECOND = 10_000_000;

const LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/;
const PS_TIME = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/;

export class NodeProcessTable implements ProcessTable {
  constructor(private readonly options: NodeProcessTableOptions) {}

  async list({ quick = false }: ProcessTableListOptions = {}): Promise<readonly ProcessEntry[]> {
    if (this.options.platform === "win32") {
      const stdout = await this.#read("powershell.exe", POWERSHELL_ARGS, POWERSHELL_TRIES_MS);
      return parseEntries(stdout, windowsSeconds);
    }
    const stdout = await this.#read("ps", PS_ARGS, quick ? PS_QUICK_TRIES_MS : PS_TRIES_MS);
    return parseEntries(stdout, psSeconds);
  }

  async #read(command: string, args: string[], triesMs: readonly number[]): Promise<string> {
    for (const timeoutMs of triesMs) {
      const result = await this.options.processRunner.run(command, args, { timeoutMs });
      if (result.endedBy === "timeout") continue;
      if (result.endedBy !== undefined) throw new ProcessTableReadError(result.endedBy);
      if (result.code !== 0) throw new ProcessTableReadError(`exit ${String(result.code)}`);
      return result.stdout;
    }
    throw new ProcessTableReadError("timeout");
  }
}

function parseEntries(
  stdout: string,
  seconds: (text: string | undefined) => number | undefined,
): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = LINE.exec(line);
    const cpuSeconds = match === null ? undefined : seconds(match[3]);
    if (match === null || cpuSeconds === undefined) continue;
    entries.push({
      command: (match[4] ?? "").trim(),
      cpuSeconds,
      pid: Number(match[1]),
      ppid: Number(match[2]),
    });
  }
  return entries;
}

function windowsSeconds(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  return Number(text) / HUNDRED_NANOSECONDS_PER_SECOND;
}

function psSeconds(text: string | undefined): number | undefined {
  const match = PS_TIME.exec(text ?? "");
  if (match === null) return undefined;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return Number(days) * 86_400 + Number(hours) * 3_600 + Number(minutes) * 60 + Number(seconds);
}

export class FakeProcessTable implements ProcessTable {
  #entries: readonly ProcessEntry[] = [];
  #failure: Error | undefined;
  /** why: a busy host, whose reads outlast a quick try and not a patient one. */
  slow = false;

  set(entries: readonly ProcessEntry[]): void {
    this.#entries = entries;
    this.#failure = undefined;
  }

  failNext(error: Error): void {
    this.#failure = error;
  }

  list(options: ProcessTableListOptions = {}): Promise<readonly ProcessEntry[]> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    if (this.slow && options.quick === true) {
      return Promise.reject(new ProcessTableReadError("timeout"));
    }
    return Promise.resolve(this.#entries);
  }
}
