import { type EventBus } from "../bus/index.js";
import {
  type BaselineService,
  type CatalogReader,
  type ComponentInstaller,
  type Core,
  type DeviceOperationClaims,
  type DeviceProvisioner,
  type DriverCatalog,
  type ManagedDeviceLifecycle,
  type ModelPreferences,
} from "../core/index.js";
import {
  type LeaseGrant,
  type LeaseRecord,
  type SerializedDecision,
} from "../core/domain/index.js";
import { type MaxPerRequester } from "../core/config/index.js";
import {
  type DeviceMode,
  type DeviceRecord,
  type Platform,
  type VirtualDevice,
} from "../driver-api/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Logger } from "../ports/logging/index.js";
import { type AcquisitionPlanner } from "./acquisition-planner.js";
import { type LeaseLifecycle } from "./lease-lifecycle.js";
import { type LeaseRequestBook } from "./lease-request-book.js";
import { type WaitQueue } from "./wait-queue.js";

export interface LeaseAcquisitionRegistry {
  readonly snapshot: {
    readonly devices: readonly DeviceRecord[];
    readonly virtualDevices: readonly VirtualDevice[];
    readonly leases: readonly LeaseRecord[];
  };
  endedLeaseId(leaseId: string): number | undefined;
}

export type AcquisitionClaims = Pick<DeviceOperationClaims, "isActive">;
export type AcquisitionQuarantine = Pick<Core["quarantine"], "enterFromStalledTransition">;
export type AcquisitionDecision = Pick<SerializedDecision, "run">;
export type AcquisitionDrivers = Pick<DriverCatalog, "get">;
export type AcquisitionPlannerPort = Pick<AcquisitionPlanner, "plan" | "planPhysical">;
export type AcquisitionQueue = Pick<
  WaitQueue,
  | "create"
  | "cancelAll"
  | "depth"
  | "enqueue"
  | "findPendingWaiter"
  | "pendingPlatforms"
  | "head"
  | "isQueued"
  | "markNew"
  | "markProcessing"
  | "notifyProgress"
  | "pending"
  | "positionOf"
  | "physicalDepth"
  | "reject"
  | "resolve"
>;

export interface LeaseAcquisitionCoordinatorOptions {
  readonly baselines: Pick<BaselineService, "current" | "isSuperseded">;
  readonly catalog: Pick<CatalogReader, "listCatalog"> &
    Pick<
      DriverCatalog,
      "backends" | "backendTakesImageTags" | "defaultBackend" | "hasBackends" | "virtualDevices"
    >;
  readonly claims: AcquisitionClaims;
  readonly components: Pick<ComponentInstaller, "install">;
  readonly decisions: AcquisitionDecision;
  readonly defaultModes: Readonly<Partial<Record<Platform, DeviceMode>>>;
  /** why: the modes the worker serves per platform (ADR 0082 §2); silent on a platform means every mode. */
  /** why: why this worker cannot serve the slim mode its `ios.modes` lists (ADR 0133 §4), so a refusal names that and not `ios.modes`. */
  readonly slimUnavailable?: (() => string | undefined) | undefined;
  readonly servedModes: Readonly<Partial<Record<Platform, readonly DeviceMode[]>>>;
  /** why: the image tag a worker gives an Android lease that names none (ADR 0078 §1). */
  readonly defaultImageTags: Readonly<Partial<Record<Platform, string>>>;
  readonly drivers: AcquisitionDrivers;
  /** why: a run release ends a lease its request got at the grant; the release coordinator is built after this one, so the root hands the ending in. */
  readonly endLease: (leaseId: string) => Promise<void>;
  readonly eventBus: Pick<EventBus, "emit">;
  /** why: Mints a request's id before admission checks, so a request refused there still has one. */
  readonly idGenerator: IdGenerator;
  readonly leases: Pick<LeaseLifecycle, "grant">;
  readonly lifecycle: Pick<
    ManagedDeviceLifecycle,
    "bootForLease" | "destroy" | "dispose" | "nameForLease" | "rebootForLease" | "shutdown"
  >;
  readonly modelPreferences: ModelPreferences;
  readonly planner: AcquisitionPlannerPort;
  readonly provisioner: Pick<DeviceProvisioner, "provision">;
  readonly queue: AcquisitionQueue;
  readonly quarantine: AcquisitionQuarantine;
  readonly registry: LeaseAcquisitionRegistry;
  readonly logger?: Logger;
  readonly requests: Pick<LeaseRequestBook<LeaseGrant>, "admit" | "holdsLeaseId" | "replay">;
  readonly maxPerRequester?: MaxPerRequester;
  /** why: with the pool on only the head of the virtual line plans; with it off every waiting request does (ADR 0101 §3). */
  readonly warmPoolEnabled: boolean;
}
