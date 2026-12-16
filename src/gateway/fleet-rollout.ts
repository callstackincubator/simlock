import { isNewerVersion } from "../contract/grammar/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { WorkerDirectory } from "./fleet-ports.js";
import type { WorkerRegistry, WorkerView } from "./worker-registry.js";

export interface FleetRolloutOptions {
  readonly clock: Clock;
  readonly directory: Pick<WorkerDirectory, "target">;
  readonly maxUnavailable: number;
  readonly version: string;
  readonly workers: Pick<WorkerRegistry, "views" | "setHeld">;
}

export interface FleetRollout {
  tick(): Promise<void>;
}

function leaseCount(view: WorkerView): number {
  return view.leases?.length ?? 0;
}

export function createFleetRollout(options: FleetRolloutOptions): FleetRollout {
  const { directory, version, workers } = options;
  const behind = (view: WorkerView): boolean =>
    view.connection === "connected" &&
    !view.drained &&
    view.version !== undefined &&
    isNewerVersion(version, view.version);
  return {
    async tick() {
      const [next] = workers
        .views()
        .filter(behind)
        .sort(
          (left, right) => leaseCount(left) - leaseCount(right) || left.id.localeCompare(right.id),
        );
      if (next === undefined) return;
      workers.setHeld(next.id, true);
      if (leaseCount(next) > 0) return;
      await directory.target(next.id)?.client()?.updateDaemon({ version });
    },
  };
}
