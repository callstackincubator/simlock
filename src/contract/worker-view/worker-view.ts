/**
 * why: The one place a worker's own reads become the fields of its worker view (ADR 0012 §1).
 *
 * A gateway reads `status.get`, `list.get` for devices, `catalog.get` and `config.get` over a
 * worker's uplink; a worker answering `worker.list` about itself reads the same four from its
 * own dispatcher. Both call this function, so the two views cannot disagree about a field. Each
 * caller adds what only it knows: `id`, `label`, `connection`, `drained`, `lastSeenAt` and
 * `version`.
 *
 * Pure: no I/O, no clock, nothing outside the contract module.
 */
import { z } from "zod";

import type { OPERATIONS } from "../operations/index.js";
import { statusDeviceSchema, type workerViewSchema } from "../schemas.js";

export const WORKER_VIEW_REFRESH_INTERVAL_MS = 30_000;

// why: ADR 0102 §5: a started or rejected backend changes the tags the catalog lists, which the gateway routes on.
export const WORKER_VIEW_CATALOG_EVENTS = [
  "component.installed",
  "driver.backend-started",
  "driver.backend-rejected",
] as const;

// why: the events after which a gateway reads a worker's baselines again at once (ADR 0061 §6): they change what `baseline.list` answers.
export const WORKER_VIEW_BASELINE_EVENTS = [
  "baseline.saved",
  "baseline.removed",
  "baseline.stale",
] as const;

// why: a worker's `update`, `lastUpdateFailure` and `autoUpdate` change on these three events (ADR 0042 §11, ADR 0125), so a gateway reads its status again at once.
export const WORKER_VIEW_UPDATE_EVENTS = [
  "daemon.update-started",
  "daemon.update-failed",
  "daemon.update-skipped",
] as const;

type Output<Name extends keyof typeof OPERATIONS> = z.infer<(typeof OPERATIONS)[Name]["output"]>;
type WorkerView = z.infer<typeof workerViewSchema>;

export interface WorkerReads {
  readonly status: Output<"status.get">;
  readonly devices?: Output<"list.get">;
  readonly catalog?: Output<"catalog.get">;
  readonly baselines?: Output<"baseline.list">;
  readonly config?: Output<"config.get">;
  readonly receivedAt: number;
}

export type WorkerViewReport = Pick<WorkerView, "health" | "host"> &
  Partial<
    Pick<
      WorkerView,
      | "autoUpdate"
      | "baselines"
      | "capabilities"
      | "capacity"
      | "catalog"
      | "devices"
      | "downloads"
      | "installs"
      | "lastUpdateFailure"
      | "latestVersion"
      | "lease"
      | "leases"
      | "load"
      | "physicalQueueDepth"
      | "queueDepth"
      | "update"
      | "waiting"
      | "warmPool"
    >
  >;

/** why: Narrowed so `driverData` -- an opaque, driver-defined blob -- stays out of every view. */
const viewDevicesSchema = z.array(statusDeviceSchema);

export function workerViewFields(reads: WorkerReads): WorkerViewReport {
  const { baselines, catalog, config, devices, receivedAt, status } = reads;
  // why: a worker's ageMs is a claim; it is already capped at a day, and readAt never goes below 0.
  const load =
    status.load === undefined
      ? {}
      : (() => {
          const { ageMs, ...parts } = status.load;
          return { load: { readAt: Math.max(0, receivedAt - ageMs), ...parts } };
        })();
  // why: a starting worker has checked nothing: its view is its health, its host and its load, and every
  // other field is absent -- never empty, which would read as "nothing is leased".
  if (status.daemon.health === "starting")
    return { health: "starting", host: status.host, ...load };
  return {
    health: status.daemon.health,
    host: status.host,
    ...load,
    installs: status.installs ?? [],
    lastUpdateFailure: status.daemon.lastUpdateFailure,
    latestVersion: status.daemon.latestVersion,
    update: status.daemon.update,
    waiting: status.waiting ?? [],
    ...(status.daemon.autoUpdate === undefined ? {} : { autoUpdate: status.daemon.autoUpdate }),
    ...(status.capabilities === undefined ? {} : { capabilities: status.capabilities }),
    ...(status.capacity === undefined ? {} : { capacity: status.capacity }),
    ...(status.warmPool === undefined ? {} : { warmPool: status.warmPool }),
    ...(status.leases === undefined ? {} : { leases: status.leases }),
    ...(status.queueDepth === undefined ? {} : { queueDepth: status.queueDepth }),
    ...(status.physicalQueueDepth === undefined
      ? {}
      : { physicalQueueDepth: status.physicalQueueDepth }),
    ...(devices === undefined ? {} : { devices: viewDevicesSchema.parse(devices) }),
    ...(catalog === undefined ? {} : { catalog: catalog.platforms }),
    ...(baselines === undefined ? {} : { baselines: baselines.baselines }),
    ...(config === undefined
      ? {}
      : {
          downloads: { policy: config.downloads.policy, timeoutMs: config.downloads.timeoutMs },
          lease: { maxTtlMs: config.lease.maxTtlMs },
        }),
  };
}
