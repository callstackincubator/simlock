import type { ComponentInstallProgress } from "../driver-api/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { ProcessHandle, ProcessResult, ProcessRunner } from "../ports/process/index.js";

// why: A platform installer ignoring `SIGTERM` must not hold an aborted install open: after this long
// it gets `SIGKILL`, the same escalation `NodeProcessRunner.run` applies to a timeout.
const SIGTERM_TO_SIGKILL_GRACE_MS = 10_000;
// why: How long to keep reading output lines after the process ended. Lines already captured are
// read in microtasks; this only bounds a pipe some grandchild still holds open.
const OUTPUT_DRAIN_MS = 1_000;

export interface InstallerProcessOptions {
  readonly onProgress: (progress: ComponentInstallProgress) => void;
  readonly signal: AbortSignal;
  /** why: Written to stdin, then closed: `sdkmanager --licenses`'s `y` answers. */
  readonly input?: string;
  /** why: `docker pull` takes its engine from the environment (`DOCKER_HOST`), which the installers of the SDKs do not. */
  readonly env?: NodeJS.ProcessEnv;
  /** why: `docker pull` prints no percentage, only a line per layer, so its caller reads each line itself; the default reads a `%`. */
  readonly progressOf?: (line: string) => number | undefined;
}

/**
 * why: How an installer process ended. `stopped` means `signal` fired and the process was ended for
 * it; `result` is then whatever the killed process left.
 */
export interface InstallerProcessOutcome {
  readonly result: ProcessResult;
  readonly stopped: boolean;
}

/**
 * why: Runs one platform installer (`xcodebuild -downloadPlatform`, `sdkmanager --install`) with no
 * timeout of its own -- the caller's budget is `ComponentInstaller`'s, and reaches this process
 * only through `signal`, which ends it. Every output line, ended at `\n` or at a bare `\r`, is
 * scanned for a percentage and reported as progress; a line with none yields nothing. Shared by both drivers so the two
 * cannot end or read their installers differently.
 */
export async function runInstallerProcess(
  runner: ProcessRunner,
  clock: Clock,
  command: string,
  args: readonly string[],
  options: InstallerProcessOptions,
): Promise<InstallerProcessOutcome> {
  if (options.signal.aborted) {
    return { result: { code: null, stderr: "", stdout: "" }, stopped: true };
  }
  // why: Installers redraw their progress bar in place with a bare `\r`; ending a line there is what
  // lets each redraw be read as it happens instead of all at once when the process exits.
  const handle = runner.spawn(command, args, {
    lineEnd: "carriage-return-too",
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  let killTimer: ReturnType<Clock["setTimer"]> | undefined;
  const stop = (): void => {
    killQuietly(handle, "SIGTERM");
    killTimer = clock.setTimer(SIGTERM_TO_SIGKILL_GRACE_MS, () => {
      killQuietly(handle, "SIGKILL");
    });
  };
  options.signal.addEventListener("abort", stop, { once: true });
  const reading = Promise.all([
    reportProgress(handle.stdout, options.onProgress, options.progressOf ?? parseProgressPercent),
    reportProgress(handle.stderr, options.onProgress, options.progressOf ?? parseProgressPercent),
  ]);
  try {
    const result = await handle.wait();
    await drained(clock, reading);
    return { result, stopped: options.signal.aborted };
  } finally {
    options.signal.removeEventListener("abort", stop);
    if (killTimer !== undefined) clock.cancel(killTimer);
  }
}

/**
 * why: The last percentage printed on a line, e.g. `12.5` from `Downloading iOS 18.0: 12.5%`.
 * `xcodebuild` formats it in the user's locale, so the decimal separator may be a comma
 * (`12,5%`); a percentage never reaches a thousand, so no grouping separator comes before `%`.
 */
function parseProgressPercent(line: string): number | undefined {
  const matches = [...line.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
  const last = matches.at(-1)?.[1];
  if (last === undefined) return undefined;
  const percent = Number.parseFloat(last.replace(",", "."));
  return percent >= 0 && percent <= 100 ? percent : undefined;
}

async function reportProgress(
  lines: AsyncIterable<string>,
  onProgress: (progress: ComponentInstallProgress) => void,
  progressOf: (line: string) => number | undefined,
): Promise<void> {
  for await (const line of lines) {
    const percent = progressOf(line);
    if (percent !== undefined) onProgress({ percent, stage: "downloading" });
  }
}

async function drained(clock: Clock, reading: Promise<unknown>): Promise<void> {
  let timer: ReturnType<Clock["setTimer"]> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = clock.setTimer(OUTPUT_DRAIN_MS, resolve);
  });
  try {
    await Promise.race([reading.then(() => undefined), deadline]);
  } finally {
    if (timer !== undefined) clock.cancel(timer);
  }
}

function killQuietly(handle: ProcessHandle, signal: NodeJS.Signals): void {
  try {
    handle.kill(signal);
  } catch {
    // why: Already exited.
  }
}

export async function runBoundedProcess(
  runner: ProcessRunner,
  clock: Clock,
  command: string,
  args: readonly string[],
  options: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<InstallerProcessOutcome & { readonly timedOut: boolean }> {
  const bounded = new AbortController();
  let timedOut = false;
  const timer = clock.setTimer(options.timeoutMs, () => {
    timedOut = true;
    bounded.abort();
  });
  const forward = (): void => {
    bounded.abort();
  };
  if (options.signal.aborted) bounded.abort();
  else options.signal.addEventListener("abort", forward, { once: true });
  try {
    const outcome = await runInstallerProcess(runner, clock, command, args, {
      onProgress: () => undefined,
      signal: bounded.signal,
    });
    return { ...outcome, timedOut };
  } finally {
    clock.cancel(timer);
    options.signal.removeEventListener("abort", forward);
  }
}
