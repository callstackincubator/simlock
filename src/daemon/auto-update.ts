import { z } from "zod";

import type { EventBus } from "../bus/index.js";
import { inWindow, type Config } from "../core/config/index.js";
import { isNewerVersion } from "../contract/grammar/index.js";
import type { AutoUpdateStatus } from "../contract/index.js";
import type { UpdateHold } from "../leasing/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { NpmCli } from "../ports/service/index.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

export type AutoPolicy = "latest" | "patch";

export type AutoPick =
  | { readonly ok: true; readonly to: string | null }
  | { readonly ok: false; readonly message: string };

export async function pickAutoUpdate(
  policy: AutoPolicy,
  running: string,
  minAgeMs: number,
  now: number,
  npm: NpmCli,
  signal?: AbortSignal,
): Promise<AutoPick> {
  const [tag, versions, times] = await Promise.all([
    npm.view("simlock@latest", signal),
    npm.versions(signal),
    npm.times(signal),
  ]);
  if (!tag.ok) return unresolved(policy, tag.message);
  if (!versions.ok) return unresolved(policy, versions.message);
  if (!times.ok) return unresolved(policy, times.message);
  const published = z.record(z.string(), z.string()).safeParse(times.value);
  const list = z.array(z.string()).safeParse(versions.value);
  if (!published.success || !list.success) return unresolved(policy, "npm's answer was unreadable");
  const allowed = list.data
    .filter((version) => !version.includes("-") && isNewerVersion(version, running))
    .filter((version) => !isNewerVersion(version, tag.output))
    .filter((version) => now - Date.parse(published.data[version] ?? "") >= minAgeMs)
    .sort((left, right) => (isNewerVersion(left, right) ? -1 : 1));
  return { ok: true, to: allowed[0] ?? null };
}

function unresolved(policy: AutoPolicy, message: string): AutoPick {
  return { ok: false, message: `could not resolve simlock@${policy}: ${message}` };
}

export function autoUpdateStatusOf(config: Pick<Config, "gateway" | "update">): AutoUpdateStatus {
  const { gateway, update } = config;
  return {
    policy: update.auto,
    window: update.window ?? null,
    minAgeMs: update.minAgeMs,
    managedBy: gateway.url !== undefined && gateway.token !== undefined ? "gateway" : null,
    lastUpdate: null,
    lastSkip: null,
    paused: false,
    halted: null,
  };
}

export interface AutoUpdateOptions {
  readonly clock: Clock;
  readonly update: Config["update"];
  readonly eventBus: Pick<EventBus, "subscribe">;
  readonly joined: boolean;
  readonly localMinuteOfDay: (epochMs: number) => number;
  readonly pick: () => AutoPick | null;
  readonly leasing: Pick<UpdateHold, "holdForUpdateIfIdle" | "releaseUpdateHold">;
  readonly coordinator: Pick<UpdateCoordinator, "startAutomatic">;
}

export interface AutoUpdate {
  dispose(): void;
}

export function localMinuteOfDay(epochMs: number): number {
  const date = new Date(epochMs);
  return date.getHours() * 60 + date.getMinutes();
}

const TICK_INTERVAL_MS = 5 * 60_000;

export function startAutoUpdate(options: AutoUpdateOptions): AutoUpdate {
  const { clock, leasing, coordinator, pick, eventBus } = options;
  if (options.joined) return { dispose: () => undefined };
  let timer: TimerHandle | undefined;
  let disposed = false;
  let attempting = false;
  const attempt = async (): Promise<void> => {
    if (attempting) return;
    attempting = true;
    try {
      const picked = pick();
      const open = inWindow(options.update.window, options.localMinuteOfDay(clock.now()));
      if (
        open &&
        picked?.ok === true &&
        picked.to !== null &&
        (await leasing.holdForUpdateIfIdle())
      ) {
        await coordinator.startAutomatic(picked.to);
      }
    } finally {
      attempting = false;
    }
  };
  const tick = async (): Promise<void> => {
    await attempt();
    if (!disposed) timer = clock.setTimer(TICK_INTERVAL_MS, () => void tick());
  };
  timer = clock.setTimer(TICK_INTERVAL_MS, () => void tick());
  const leaseEnded = (): void => {
    void attempt();
  };
  const unsubscribe = [
    eventBus.subscribe("lease.released", leaseEnded),
    eventBus.subscribe("lease.expired", leaseEnded),
  ];
  return {
    dispose: () => {
      disposed = true;
      for (const off of unsubscribe) off();
      if (timer !== undefined) clock.cancel(timer);
    },
  };
}
