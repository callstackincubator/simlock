import {
  createFleetRollout,
  type FleetRolloutOptions,
  type FleetRolloutRecord,
} from "./fleet-rollout.js";
import { buildFleet, connectWorker } from "./test-fleet.js";
import { leaseFixture, ScriptedWorkerClient } from "./test-support.js";

export const GATEWAY_VERSION = "0.12.0";

export function memoryFile(initial: FleetRolloutRecord = {}) {
  const file = {
    record: initial,
    read: async (): Promise<FleetRolloutRecord> => structuredClone(file.record),
    write: async (record: FleetRolloutRecord): Promise<void> => {
      file.record = structuredClone(record);
    },
  };
  return file;
}

// why: the fake clock starts at minute 0 of a local day, so a window is written in minutes since the test began.
export const minuteOf = (epochMs: number): number => Math.floor(epochMs / 60_000) % 1_440;

export function rolloutOver(
  fleet: ReturnType<typeof buildFleet>,
  maxUnavailable = 1,
  file: ReturnType<typeof memoryFile> = memoryFile(),
  window: string | undefined = undefined,
  extra: Partial<FleetRolloutOptions> = {},
) {
  return createFleetRollout({
    step: () => null,
    update: { ready: () => true, requireInstall: async () => {}, start: async () => true },
    clock: fleet.clock,
    coordinator: fleet.coordinator,
    localMinuteOfDay: minuteOf,
    window: () => window,
    directory: fleet.directory,
    eventBus: fleet.eventBus,
    file,
    maxUnavailable,
    version: GATEWAY_VERSION,
    workers: fleet.workers,
    ...extra,
  });
}

export function addWorker(
  fleet: ReturnType<typeof buildFleet>,
  workerId: string,
  version: string,
  leaseCount = 0,
): ScriptedWorkerClient {
  const client = new ScriptedWorkerClient();
  fleet.directory.add(workerId, client);
  connectWorker(fleet.workers, workerId, {
    leases: Array.from({ length: leaseCount }, (_, index) =>
      leaseFixture(`${workerId}-lease-${index}`, `dev-${index}`),
    ),
  });
  fleet.workers.refresh(workerId, { version });
  return client;
}
