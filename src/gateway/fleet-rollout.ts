import type { Clock } from "../ports/clock/index.js";
import type { WorkerDirectory } from "./fleet-ports.js";
import type { WorkerRegistry } from "./worker-registry.js";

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

export function createFleetRollout(_options: FleetRolloutOptions): FleetRollout {
  return { tick: async () => undefined };
}
