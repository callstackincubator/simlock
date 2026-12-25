import { updateRequestedVersionSchema } from "../contract/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { NpmCli } from "../ports/service/index.js";
import { pickAutoUpdate, type AutoPick, type AutoPolicy } from "./auto-update.js";
import { errorMessage } from "../shared/error-message/index.js";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface VersionCheck {
  latest(): string | null;
  pick(): AutoPick | null;
  dispose(): void;
}

export interface VersionCheckOptions {
  readonly npm: NpmCli;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly enabled: boolean;
  readonly auto?: {
    readonly policy: AutoPolicy;
    readonly minAgeMs: number;
    readonly running: string;
    /** why: set on a gateway, whose pick is a step over the versions of the workers it counts (I12). */
    readonly counted?: () => readonly string[];
  };
}

export function startVersionCheck(options: VersionCheckOptions): VersionCheck {
  const { npm, clock, logger, enabled } = options;
  if (!enabled) return { latest: () => null, pick: () => null, dispose: () => undefined };
  let latest: string | null = null;
  let picked: AutoPick | null = null;
  let timer: TimerHandle | undefined;
  let disposed = false;
  const controller = new AbortController();

  const check = async (): Promise<void> => {
    const viewed = await npm.view("simlock@latest", controller.signal).then(
      (outcome) => outcome,
      (error: unknown) => ({
        ok: false as const,
        message: errorMessage(error),
      }),
    );
    if (disposed) return;
    if (options.auto !== undefined) {
      const { policy, minAgeMs, running } = options.auto;
      const pick = await pickAutoUpdate(
        policy,
        running,
        minAgeMs,
        clock.now(),
        npm,
        controller.signal,
        options.auto.counted?.(),
      );
      if (disposed) return;
      picked = pick;
    }
    const parsed = viewed.ok ? updateRequestedVersionSchema.safeParse(viewed.output.trim()) : null;
    if (parsed?.success === true) latest = parsed.data;
    else
      logger.warn("Latest Simlock version check failed", {
        message: viewed.ok ? "unreadable answer" : viewed.message,
      });
    timer = clock.setTimer(CHECK_INTERVAL_MS, () => void check());
  };
  void check();

  return {
    latest: () => latest,
    pick: () => picked,
    dispose: () => {
      disposed = true;
      controller.abort();
      if (timer !== undefined) clock.cancel(timer);
    },
  };
}
