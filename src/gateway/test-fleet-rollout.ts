import {
  createFleetRollout,
  type FleetRolloutOptions,
  type FleetRolloutRecord,
  type GatewayOwnUpdate,
} from "./fleet-rollout.js";
import type { EventBus } from "../bus/index.js";
import { inWindow } from "../daemon/update-window.js";
import type { FakeClock } from "../ports/clock/index.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import type { WorkerDirectory } from "./fleet-ports.js";
import { connectWorker } from "./test-fleet.js";
import type { WorkerRegistry } from "./worker-registry.js";
import { leaseFixture, ScriptedWorkerClient } from "./test-support.js";

/** why: what `buildFleet` and the dispatcher's `harness` both hand back, so the rollout runs over either. */
export interface RolloutFleet {
  readonly clock: FakeClock;
  readonly coordinator: FleetLeaseCoordinator;
  readonly directory: WorkerDirectory & {
    add(workerId: string, client: ScriptedWorkerClient): void;
  };
  readonly eventBus: EventBus;
  readonly workers: WorkerRegistry;
}

export const GATEWAY_VERSION = "0.12.0";

export function memoryFile(initial: FleetRolloutRecord = {}) {
  const file = {
    record: initial,
    read: async (): Promise<FleetRolloutRecord> => structuredClone(file.record),
    update: async (
      edit: (record: FleetRolloutRecord) => FleetRolloutRecord,
    ): Promise<FleetRolloutRecord> => {
      const record = edit(structuredClone(file.record));
      file.record = structuredClone(record);
      return record;
    },
  };
  return file;
}

// why: the fake clock starts at minute 0 of a local day, so a window is written in minutes since the test began.
const minuteOf = (epochMs: number): number => Math.floor(epochMs / 60_000) % 1_440;

type RolloutExtra = Partial<Omit<FleetRolloutOptions, "update">> & {
  readonly update?: Partial<GatewayOwnUpdate>;
};

export function rolloutOver(
  fleet: RolloutFleet,
  maxUnavailable = 1,
  file: ReturnType<typeof memoryFile> = memoryFile(),
  window: string | undefined = undefined,
  { update, ...extra }: RolloutExtra = {},
) {
  return createFleetRollout({
    step: () => null,
    update: {
      ready: () => true,
      requireInstall: async () => {},
      newerOnDisk: async () => false,
      start: async () => true,
      ...update,
    },
    clock: fleet.clock,
    coordinator: fleet.coordinator,
    localMinuteOfDay: minuteOf,
    window: () => window,
    inWindow,
    directory: fleet.directory,
    eventBus: fleet.eventBus,
    file,
    maxUnavailable,
    // why: a gateway that has run past the 10 minutes a start holds the rollout back; a test of a restart passes its own start.
    startedAt: fleet.clock.now() - 10 * 60_000,
    version: GATEWAY_VERSION,
    workers: fleet.workers,
    ...extra,
  });
}

export function addWorker(
  fleet: RolloutFleet,
  workerId: string,
  version: string,
  leaseCount = 0,
  label?: string,
): ScriptedWorkerClient {
  const client = new ScriptedWorkerClient();
  fleet.directory.add(workerId, client);
  connectWorker(fleet.workers, workerId, {
    ...(label === undefined ? {} : { label }),
    leases: Array.from({ length: leaseCount }, (_, index) =>
      leaseFixture(`${workerId}-lease-${index}`, `dev-${index}`),
    ),
  });
  fleet.workers.refresh(workerId, { version });
  return client;
}
