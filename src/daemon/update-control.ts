import type { Config } from "../core/config/index.js";
import type { UpdateControl } from "../dispatch/index.js";
import type { Clock } from "../ports/clock/index.js";
import { autoUpdateStatusOf, haltOf, type AutoUpdate } from "./auto-update.js";
import type { AutoUpdateRecord } from "./auto-update-state.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

/** why: ADR 0125 §11: a worker's `update.*` act on S1 through its coordinator, so they work with `update.auto` off, when no automatic update runs. */
export function workerUpdateControl(options: {
  readonly autoUpdate: () => AutoUpdate | undefined;
  readonly clock: Clock;
  readonly config: Pick<Config, "gateway" | "update">;
  readonly coordinator: Pick<UpdateCoordinator, "autoFile" | "autoState">;
}): UpdateControl {
  const { autoUpdate, clock, config, coordinator } = options;
  const change = (edit: (record: AutoUpdateRecord) => AutoUpdateRecord): Promise<void> =>
    coordinator.autoFile().write(edit(coordinator.autoState()));
  return {
    status: () => {
      const stored = coordinator.autoState();
      return {
        autoUpdate:
          autoUpdate()?.status() ??
          autoUpdateStatusOf(config, null, stored.lastUpdate ?? null, haltOf(stored)),
        rollout: null,
      };
    },
    pause: () => change(({ now: _now, ...kept }) => ({ ...kept, paused: true })),
    resume: () => change(({ halted: _halted, paused: _paused, failed: _failed, ...kept }) => kept),
    now: () => change((record) => ({ ...record, now: { at: clock.now() } })),
  };
}
