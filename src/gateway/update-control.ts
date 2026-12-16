import type { AutoUpdateStatus } from "../contract/index.js";
import type { UpdateControl } from "../dispatch/index.js";
import { clearHalt, type FleetRollout, type FleetRolloutFile } from "./fleet-rollout.js";

/** why: ADR 0125 §11: a gateway's `update.*` read its policy from the daemon's status and its rollout from the one it built, which is absent with `update.auto` off. */
export function gatewayUpdateControl(options: {
  readonly autoUpdate: () => AutoUpdateStatus;
  readonly file: FleetRolloutFile;
  readonly rollout: Pick<FleetRollout, "report" | "pause" | "resume" | "now"> | undefined;
}): UpdateControl {
  return {
    status: () => ({
      autoUpdate: options.autoUpdate(),
      rollout: options.rollout?.report() ?? null,
    }),
    pause: async () => options.rollout?.pause(),
    resume: async () => {
      await (options.rollout?.resume() ?? clearHalt(options.file));
    },
    now: async () => options.rollout?.now(),
  };
}
