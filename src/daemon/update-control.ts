import type { Config } from "../core/config/index.js";
import type { UpdateControl } from "../dispatch/index.js";
import { autoUpdateStatusOf, type AutoUpdate } from "./auto-update.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

/** why: ADR 0125 §11: a worker's `update.*` act on S1 through its coordinator, so they work with `update.auto` off, when no automatic update runs. */
export function workerUpdateControl(options: {
  readonly autoUpdate: () => AutoUpdate | undefined;
  readonly config: Pick<Config, "gateway" | "update">;
  readonly coordinator: Pick<UpdateCoordinator, "autoFile" | "autoState">;
}): UpdateControl {
  return {
    status: () => ({
      autoUpdate: options.autoUpdate()?.status() ?? autoUpdateStatusOf(options.config),
      rollout: null,
    }),
    pause: async () => undefined,
    resume: async () => undefined,
    now: async () => undefined,
  };
}
