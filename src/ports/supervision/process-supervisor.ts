import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { windowsKillCommand } from "../process/index.js";

/**
 * why: Liveness and signalling for a process addressed by pid rather than by a handle.
 *
 * `ProcessRunner` covers processes this daemon spawned and still holds; this port covers
 * the ones it does not: a supervised child recorded on disk outlives the daemon that
 * started it, so after a crash the only thing left to ask about it is its pid.
 */
export interface ProcessSupervisor {
  isAlive(pid: number): boolean;
  /**
   * why: best effort; a pid that is already gone is not an error. With `tree`, on Windows the
   * process and what it started end together: a detached child there runs under a `conhost.exe`
   * wrapper (`headlessLaunch`), and a recorded pid is the wrapper's, which ends alone otherwise.
   */
  signal(pid: number, signal: NodeJS.Signals, options?: { readonly tree?: boolean }): void;
  /**
   * why: a recorded pid may since have been handed to another process, so a caller proves what
   * it is from its arguments before signalling it. They come back unquoted and joined by single
   * spaces on every platform, as `ps -o args=` prints them, so one matcher reads them all; a
   * read that fails, times out or prints nothing is `undefined`, never a guess.
   */
  commandLine(pid: number): Promise<string | undefined>;
}

export interface NodeProcessSupervisorOptions {
  readonly platform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
}

export class NodeProcessSupervisor implements ProcessSupervisor {
  readonly #options: NodeProcessSupervisorOptions;

  constructor(options: NodeProcessSupervisorOptions) {
    this.#options = options;
  }

  commandLine(pid: number): Promise<string | undefined> {
    return this.#readCommandLine(pid, Infinity);
  }

  async #readCommandLine(pid: number, cap: number): Promise<string | undefined> {
    if (!isAddressablePid(pid)) {
      return undefined;
    }

    const windows = this.#options.platform === "win32";
    let result: ProcessResult;
    try {
      result = windows
        ? await this.#options.processRunner.run("powershell.exe", windowsCommandLineRead(pid), {
            timeoutMs: Math.min(POWERSHELL_COMMAND_LINE_TIMEOUT_MS, cap),
          })
        : await this.#options.processRunner.run("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
            timeoutMs: Math.min(PS_COMMAND_LINE_TIMEOUT_MS, cap),
          });
    } catch {
      return undefined;
    }

    const line = result.code === 0 ? (result.stdout.split("\n")[0]?.trim() ?? "") : "";
    if (line === "") {
      return undefined;
    }

    return windows ? windowsArguments(line).join(" ") : line;
  }

  isAlive(pid: number): boolean {
    if (!isAddressablePid(pid)) {
      return false;
    }

    try {
      process.kill(pid, 0);
      return true;
    } catch (error: unknown) {
      // why: Both ESRCH (gone) and EPERM (alive, but another user's) answer "no" here, and
      // deliberately so: this port exists to decide whether a recorded pid is a process
      // this daemon can still reap. One it may not signal is not that, whatever it is --
      // and reporting it alive would leave the caller waiting on a kill that can never
      // land. Anything else is a bug rather than an answer about a process, and reporting
      // it as "not alive" would hide it behind a plausible-looking result.
      if (isFailureWithCode(error, NOT_ALIVE_CODES)) {
        return false;
      }

      throw error;
    }
  }

  signal(pid: number, signal: NodeJS.Signals, options?: { readonly tree?: boolean }): void {
    if (!isAddressablePid(pid)) {
      return;
    }

    if (options?.tree === true && this.#options.platform === "win32") {
      // why: depth 2 is the wrapper, its program and the program's children (the emulator's
      // qemu), each only if it started after its parent did, as `windowsKillScript` checks.
      const { command, args } = windowsKillCommand(pid, 2);
      // why: the fallback runs up to `TREE_KILL_TIMEOUT_MS` later, when the pid may belong to another process, so the wrapper's command line is read now and the fallback signals only a pid that still shows the same one. An unreadable line sends nothing, as `commandLine` says. This read is capped at `TREE_KILL_FIRST_READ_CAP_MS`, the 5 s it always had, so the longer Windows bound delays the fallback's second read but never widens the span in which a reused pid can match the first: a read that answers later than that would match a stranger's line.
      const before = this.#readCommandLine(pid, TREE_KILL_FIRST_READ_CAP_MS);
      // why: `run` bounds the helper, which `spawn` would not; the helper answers later than this call returns, so a run that never finished (spawn error, timeout, killed) ends the wrapper alone, as before, if the pid is still the wrapper. A numeric exit, including the script's exit 1 for a wrapper already gone, sends nothing: that pid may be reused by now.
      const fallBack = () => {
        void this.#signalWrapper(pid, signal, before).catch(() => {
          // why: best effort, and nobody is waiting on this call any more.
        });
      };
      void this.#options.processRunner
        .run(command, args, { stdio: "ignore", timeoutMs: TREE_KILL_TIMEOUT_MS })
        .then((result) => {
          if (result.code === null || result.endedBy !== undefined) fallBack();
        }, fallBack);
      return;
    }

    this.#signalAlone(pid, signal);
  }

  async #signalWrapper(
    pid: number,
    signal: NodeJS.Signals,
    before: Promise<string | undefined>,
  ): Promise<void> {
    const wrapper = await before;
    if (wrapper !== undefined && (await this.commandLine(pid)) === wrapper) {
      this.#signalAlone(pid, signal);
    }
  }

  #signalAlone(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(pid, signal);
    } catch (error: unknown) {
      if (isFailureWithCode(error, NO_SUCH_PROCESS_CODES)) {
        return;
      }

      throw error;
    }
  }
}

export interface SignalRecord {
  readonly pid: number;
  readonly signal: NodeJS.Signals;
}

/**
 * why: Records signals instead of sending them, and lets a test decide which pids are alive.
 * Signalling deliberately does not kill anything here: whether a process dies on SIGTERM,
 * ignores it, or dies only on SIGKILL is exactly what the supervision code under test has
 * to cope with, so the test says which of those happened.
 */
export class FakeProcessSupervisor implements ProcessSupervisor {
  readonly signals: SignalRecord[] = [];
  /** why: the pids signalled with `tree`, kept apart so `signals` keeps one shape for every caller. */
  readonly treeSignals: number[] = [];
  readonly commandLineReads: number[] = [];
  readonly #live = new Set<number>();
  readonly #commandLines = new Map<number, (string | undefined)[]>();

  constructor(livePids: readonly number[] = []) {
    for (const pid of livePids) {
      this.#live.add(pid);
    }
  }

  isAlive(pid: number): boolean {
    return this.#live.has(pid);
  }

  signal(pid: number, signal: NodeJS.Signals, options?: { readonly tree?: boolean }): void {
    this.signals.push({ pid, signal });
    if (options?.tree === true) this.treeSignals.push(pid);
  }

  markAlive(pid: number): void {
    this.#live.add(pid);
  }

  markDead(pid: number): void {
    this.#live.delete(pid);
  }

  commandLine(pid: number): Promise<string | undefined> {
    this.commandLineReads.push(pid);
    const answers = this.#commandLines.get(pid) ?? [];
    return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]);
  }

  /** why: a pid's second read can differ from its first (it exited and its number was reused), so each read takes the next answer and the last one repeats. */
  answerCommandLine(pid: number, ...answers: (string | undefined)[]): void {
    this.#commandLines.set(pid, [...answers]);
  }
}

/** why: `ps` answers in milliseconds, so a hung one is ended at 5 s rather than held longer. */
const PS_COMMAND_LINE_TIMEOUT_MS = 5_000;
/** why: PowerShell's start on a loaded Windows host takes seconds: nine CI runs took 3.1 s to 4.1 s when they passed and were ended at 5 s when they did not (#2342). */
const POWERSHELL_COMMAND_LINE_TIMEOUT_MS = 15_000;
const TREE_KILL_TIMEOUT_MS = 10_000;
/** why: the first tree-kill read's cap is the bound it had before the Windows read became 15 s (#2342), so a pid reused at 6 s is never matched by a read that answers at 8 s. */
const TREE_KILL_FIRST_READ_CAP_MS = 5_000;

/**
 * why: Windows has no `ps`; `Win32_Process` holds the command line as the parent passed it.
 * PowerShell writes a redirected stdout in the console's code page unless told otherwise, which
 * would turn a non-ASCII path into one no caller's marker matches.
 */
function windowsCommandLineRead(pid: number): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
  ];
}

/**
 * why: Windows passes a child one string, quoted by its parent (libuv, for Node), and a quoted
 * argument would not match a caller's marker. This splits it back as the C runtime does: the
 * program name ends at its closing quote or first blank; elsewhere 2n backslashes before a quote
 * are n and the quote toggles quoting, 2n+1 are n and a literal quote, and other backslashes
 * are literal.
 */
function windowsArguments(commandLine: string): string[] {
  const program = /^"([^"]*)"?|^[^ \t]*/.exec(commandLine) as RegExpExecArray;
  return [program[1] ?? program[0], ...splitWindowsArguments(commandLine.slice(program[0].length))];
}

/** why: a quote with the backslashes before it is one token, as their count decides what both mean. */
const WINDOWS_ARGUMENT_TOKEN = /(\\*)"|[ \t]+|\\+|[^\\" \t]+/g;

interface ArgumentSplit {
  readonly args: string[];
  current: string | undefined;
  quoted: boolean;
}

function splitWindowsArguments(rest: string): string[] {
  const split: ArgumentSplit = { args: [], current: undefined, quoted: false };
  for (const [token, slashes] of rest.matchAll(WINDOWS_ARGUMENT_TOKEN)) {
    if (slashes !== undefined) appendQuote(split, slashes.length);
    else if (!split.quoted && /^[ \t]/.test(token)) endArgument(split);
    else split.current = (split.current ?? "") + token;
  }
  endArgument(split);
  return split.args;
}

function appendQuote(split: ArgumentSplit, slashes: number): void {
  const literal = slashes % 2 === 1;
  split.current = `${split.current ?? ""}${"\\".repeat(Math.floor(slashes / 2))}${literal ? '"' : ""}`;
  if (!literal) split.quoted = !split.quoted;
}

function endArgument(split: ArgumentSplit): void {
  if (split.current !== undefined) split.args.push(split.current);
  split.current = undefined;
}

/** why: The pid is gone, or belongs to a user this process may not signal. */
const NOT_ALIVE_CODES = new Set(["ESRCH", "EPERM"]);

const NO_SUCH_PROCESS_CODES = new Set(["ESRCH"]);

/** why: `process.kill` refuses anything outside a signed 32-bit integer with a `RangeError`. */
const MAX_PID = 2 ** 31 - 1;

/**
 * why: Whether this number addresses one process at all. `process.kill` reads `0` as "every
 * process in my group" and a negative pid as a whole group -- `-1` as every process this
 * user may signal -- so a pid read back from a corrupt record on disk could turn a
 * routine `SIGKILL` of a stale child into the end of the user's login session. Guarding
 * here rather than in each caller is the point: this port is the primitive they all pass
 * through (safety rule 1).
 */
function isAddressablePid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID;
}

function isFailureWithCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.has(error.code)
  );
}
