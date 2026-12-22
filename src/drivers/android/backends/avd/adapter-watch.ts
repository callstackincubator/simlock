import type { Clock } from "../../../../ports/clock/index.js";
import { BootTimeoutError } from "../../../../driver-api/index.js";
import { EmulatorExitedError } from "./emulator-failures.js";
import {
  adapterOf,
  cutDetail,
  HostGpuRefused,
  judgeAdapter,
  type AdapterTrial,
} from "./host-gpu.js";

/** why: the emulator prints its adapter within a second or so of its start; a quarter of a second finds it soon without reading the log on every turn. */
const ADAPTER_POLL_MS = 250;

interface AdapterWatchOptions {
  readonly clock: Clock;
  readonly delay: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly limitMs: number;
  /** why: the whole log, `undefined` when it cannot be read. */
  readonly readLog: () => Promise<string | undefined>;
  readonly signal: AbortSignal | undefined;
  readonly startedAt: number;
  /** why: the last lines of the log, for a reason and the `output` of a diagnostic. */
  readonly tail: () => Promise<readonly string[]>;
  readonly trial: AdapterTrial;
}

/** why: what `Emulator.start` asks of a trial's watch, so a start with no trial asks the same of one that never decides. */
export interface TrialWatch {
  run(active: () => boolean): Promise<never>;
  conclude(cause: unknown): Promise<void>;
}

/** why: a boot that is no trial decides nothing about the GPU. */
export const NO_WATCH: TrialWatch = {
  conclude: () => Promise.resolve(),
  run: () => new Promise<never>(() => undefined),
};

/** why: only a boot that is ready, exited or ran out of time says anything of the GPU; any other error is the boot's own. */
function endsTheTrial(cause: unknown): boolean {
  return (
    cause === undefined || cause instanceof EmulatorExitedError || cause instanceof BootTimeoutError
  );
}

/** why: ADR 0120 §5, I3: the trial boot of a host GPU check. The first whole `Graphics Adapter` line of the emulator's log decides: a GPU is recorded at once and the boot goes on, anything else (a software name, no name, an exit before the line, no line within the limit) refuses with `HostGpuRefused`. The trial has one verdict, made once by whoever asks first and awaited by the boot's end, so a refusal still being made when the boot is ready, exits or times out is the error the boot ends with. Any other end of the boot is the boot's own error and decides nothing. */
export class AdapterWatch implements TrialWatch {
  readonly #options: AdapterWatchOptions;
  #verdict: Promise<void> | undefined;

  constructor(options: AdapterWatchOptions) {
    this.#options = options;
  }

  /** why: polls the log while the boot is `active`; it never settles when the boot goes on, and rejects with the refusal when the trial says the GPU does not work. */
  async run(active: () => boolean): Promise<never> {
    const { clock, delay, limitMs, readLog, signal, startedAt } = this.#options;
    while (active() && this.#verdict === undefined && signal?.aborted !== true) {
      const adapter = adapterOf((await readLog()) ?? "", true);
      if (this.#verdict !== undefined) break;
      if (adapter !== undefined) {
        await this.#settle(() => this.#decide(adapter));
        break;
      }
      const left = limitMs - (clock.now() - startedAt);
      if (left <= 0) {
        await this.#settle(() => this.#refuseNoAdapter(`within ${String(limitMs)} ms`));
        break;
      }
      await delay(Math.min(ADAPTER_POLL_MS, left), signal);
    }
    return await new Promise<never>(() => undefined);
  }

  /** why: the boot ended (`cause`, or `undefined` when it is ready): a verdict already being made is awaited; else the log is read once more, since the emulator may have written its line just before it exited, and no line is a refusal after an exit, a timeout or a ready boot. Any other error is the boot's own. */
  async conclude(cause: unknown): Promise<void> {
    if (!endsTheTrial(cause)) return;
    await this.#settle(async () => {
      const adapter = adapterOf((await this.#options.readLog()) ?? "", false);
      if (adapter !== undefined) return this.#decide(adapter);
      return await this.#refuseWithout(cause);
    });
  }

  /** why: the trial's one verdict: the first caller makes it, every later one waits for the same answer. */
  #settle(make: () => Promise<void>): Promise<void> {
    this.#verdict ??= make();
    return this.#verdict;
  }

  async #refuseWithout(cause: unknown): Promise<void> {
    if (cause instanceof EmulatorExitedError) {
      throw new HostGpuRefused(
        cutDetail(
          `the emulator exited (${cause.termination}) before it named a graphics adapter; ${this.#ending(cause.logLines)}`,
        ),
        cause.logLines,
      );
    }
    await this.#refuseNoAdapter(
      cause === undefined
        ? "by the time its boot was ready"
        : `within ${String(this.#options.limitMs)} ms`,
    );
  }

  /** why: the verdict on a name: usable is recorded and the boot goes on. */
  async #decide(adapter: string): Promise<void> {
    const verdict = judgeAdapter(adapter);
    if (verdict.usable) {
      this.#options.trial.onUsable(verdict.detail);
      return;
    }
    throw new HostGpuRefused(cutDetail(verdict.reason), []);
  }

  async #refuseNoAdapter(when: string): Promise<never> {
    const lines = await this.#options.tail();
    throw new HostGpuRefused(
      cutDetail(`the emulator's log named no graphics adapter ${when}; ${this.#ending(lines)}`),
      lines,
    );
  }

  #ending(lines: readonly string[]): string {
    return `its log ends: ${lines.at(-1) ?? "(its log is empty)"}`;
  }
}
