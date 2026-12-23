import type { Clock } from "../ports/clock/index.js";
import {
  type ProcessHandle,
  type ProcessResult,
  type ProcessRunner,
  ProcessSpawnError,
} from "../ports/process/index.js";
import { errorMessage } from "../shared/error-message/index.js";

export type ProgramOutcome =
  | { readonly kind: "finished"; readonly result: ProcessResult }
  /** why: no process ran, so nothing was changed; `why` completes "simslim ...", as below. */
  | { readonly kind: "not-run"; readonly why: string }
  /** why: it ran and was ended before it answered, so it may have done its work or not. */
  | { readonly kind: "no-end"; readonly why: string };

interface SimslimProgramOptions {
  readonly clock: Clock;
  readonly environment: NodeJS.ProcessEnv;
  readonly path: string;
  readonly processRunner: ProcessRunner;
}

/** why: the longest answer is `profiles --json`, 27 KB in 0.18.0. */
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_ERROR_TEXT = 200;

/** why: every call of simslim is made here, so each is bounded, ends with its child processes, and sees none of the daemon's `SIMSLIM_*` variables. */
export class SimslimProgram {
  readonly #calls = new Set<AbortController>();
  readonly #clock: Clock;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #path: string;
  readonly #processRunner: ProcessRunner;
  #stopped = false;

  constructor(options: SimslimProgramOptions) {
    this.#clock = options.clock;
    this.#environment = Object.fromEntries(
      Object.entries(options.environment).filter(([name]) => !name.startsWith("SIMSLIM_")),
    );
    this.#path = options.path;
    this.#processRunner = options.processRunner;
  }

  /** why: the caller is answered at the deadline itself: the kill is a SIGKILL of the whole process group, and a child slow to be reaped must not stretch the budget. */
  async call(name: string, args: readonly string[], timeoutMs: number): Promise<ProgramOutcome> {
    if (this.#stopped) return { kind: "not-run", why: "was stopped with the daemon" };
    const ending = new AbortController();
    this.#calls.add(ending);
    let child: ProcessHandle;
    try {
      child = this.#processRunner.spawn(this.#path, args, {
        env: this.#environment,
        maxStdoutBytes: MAX_STDOUT_BYTES,
        signal: ending.signal,
      });
    } catch (error: unknown) {
      this.#calls.delete(ending);
      return { kind: "not-run", why: startFailure(error) };
    }
    let deadline: ReturnType<Clock["setTimer"]> | undefined;
    const late = new Promise<ProgramOutcome>((resolve) => {
      deadline = this.#clock.setTimer(timeoutMs, () => {
        ending.abort();
        resolve({
          kind: "no-end",
          why: `did not answer \`${name}\` within ${String(timeoutMs / 1000)} s`,
        });
      });
    });
    const ended = child.wait().then(
      (result): ProgramOutcome => outcomeOf(result),
      (error: unknown): ProgramOutcome => ({ kind: "no-end", why: startFailure(error) }),
    );
    try {
      return await Promise.race([ended, late]);
    } finally {
      if (deadline !== undefined) this.#clock.cancel(deadline);
      this.#calls.delete(ending);
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const ending of this.#calls) ending.abort();
  }
}

function outcomeOf(result: ProcessResult): ProgramOutcome {
  if (result.endedBy === "aborted") return { kind: "no-end", why: "was stopped with the daemon" };
  if (result.endedBy !== undefined) return { kind: "no-end", why: "answered without end" };
  // why: macOS ends a program its security rules refuse with a signal, SIGKILL as a rule.
  if (result.code === null) {
    return { kind: "no-end", why: `was ended by ${result.signal ?? "a signal"}` };
  }
  return { kind: "finished", result };
}

function startFailure(error: unknown): string {
  return error instanceof ProcessSpawnError
    ? "may not be executed"
    : `could not be started: ${errorMessage(error).slice(0, MAX_ERROR_TEXT)}`;
}

/** why: a failed call says why on stderr, as `simslim: <reason>` after any progress lines; a log line and a refusal carry only that, bounded. */
export function failureText(result: ProcessResult): string {
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const said = lines.at(-1)?.replace(/^simslim: /, "") ?? "it said nothing";
  return `exit ${String(result.code)}: ${said.slice(0, MAX_ERROR_TEXT)}`;
}
