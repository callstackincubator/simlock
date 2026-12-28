import type { EventBus } from "../bus/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Logger } from "../ports/logging/index.js";
import {
  type ComponentInstaller,
  type Core,
  type CorePorts,
  type ModelPreferences,
  type StartupRead,
} from "../core/index.js";
import { type Config } from "../core/config/index.js";
import {
  type LeaseGrant,
  type LeaseRecord,
  type LeaseRequestFailure,
} from "../core/domain/index.js";
import {
  type DeviceMode,
  type DeviceSpec,
  type Platform,
  type VirtualSpec,
  type DeviceRequest,
} from "../driver-api/index.js";
import { AcquisitionPlanner } from "./acquisition-planner.js";
import { LeaseAcquisitionCoordinator } from "./lease-acquisition-coordinator.js";
import { LeaseExpiryScheduler } from "./lease-expiry-scheduler.js";
import { LeaseHealthMonitor } from "./lease-health-monitor.js";
import { LeaseLifecycle } from "./lease-lifecycle.js";
import type {
  ClientReleaseReason,
  DeviceModeReader,
  LeaseCommands,
  LeaseEndParticipant,
  QueueControl,
} from "./lease-ports.js";
import { LeaseIdleClock } from "./lease-idle-clock.js";
import { LeaseReleaseCoordinator } from "./lease-release-coordinator.js";
import { LeaseRequestBook, type WaitingRequest } from "./lease-request-book.js";
import { LeaseReconciler } from "./lease-reconciler.js";
import { emitLeaseRefusal } from "./lease-refusal.js";
import { LeaseStartup } from "./lease-startup.js";
import { PhysicalDeviceWatcher } from "./physical-device-watcher.js";
import { type LeaseRequestOptions, WaitQueue } from "./wait-queue.js";
import { errorMessage } from "../shared/error-message/index.js";

export type LeasingConfig = Pick<Config, "health" | "lease"> & {
  readonly warmPool: Pick<Config["warmPool"], "enabled">;
};

export interface LeasingOptions {
  readonly clock: Clock;
  readonly components: Pick<ComponentInstaller, "claimProvision" | "install">;
  readonly config: LeasingConfig;
  readonly core: Core;
  readonly eventBus: EventBus;
  readonly idGenerator: IdGenerator;
  /**
   * why: a backgrounded reclaim has no caller left to reject to; without this its only trace is the
   * device's own registry state.
   */
  readonly logger?: Logger | undefined;
  readonly describeFailure?: ((error: unknown) => LeaseRequestFailure) | undefined;
  readonly defaultModes?: Readonly<Partial<Record<Platform, DeviceMode>>> | undefined;
  /** why: the device modes the worker serves per platform, built from config by the composition root (ADR 0082 §2). Omitted, or silent on a platform, means every mode. */
  readonly slimUnavailable?: (() => string | undefined) | undefined;
  readonly servedModes?: Readonly<Partial<Record<Platform, readonly DeviceMode[]>>> | undefined;
  /** why: the worker's default image tag per platform, built from config by the composition root (ADR 0078 §1). */
  readonly defaultImageTags?: Readonly<Partial<Record<Platform, string>>> | undefined;
  readonly modelPreferences?: ModelPreferences | undefined;
  /** why: not started on build: a health probe would shell out while startup convergence does. */
  readonly healthMonitor?: boolean | undefined;
  readonly leaseEndParticipants?: readonly LeaseEndParticipant[] | undefined;
}

export interface UpdateHold {
  holdForUpdate(): Promise<void>;
  holdForUpdateIfIdle(): Promise<boolean>;
  releaseUpdateHold(): Promise<void>;
}

export interface Leasing extends LeaseCommands, QueueControl, DeviceModeReader, UpdateHold {
  /**
   * why: building leasing does not connect them, so building one over a core never re-points that core's
   * ports.
   */
  readonly corePorts: CorePorts;
  readonly requests: LeaseRequestBook<LeaseGrant>;
  readonly healthMonitor: LeaseHealthMonitor | undefined;
  /** why: wired whatever `health.enabled` says; the daemon arms it after startup convergence. */
  readonly physicalDeviceWatcher: PhysicalDeviceWatcher;
  expire(leaseId: string): Promise<void>;
  settleRequests(): Promise<void>;
  /** why: runs before core's `converge`, so no device convergence picks a device this is about to release. */
  reconcile(read: StartupRead): Promise<void>;
  announceQueueDepth(): void;
  /**
   * why: runs before `dispose`: a reclaim that settles into a purge failure arms a quarantine retry
   * timer, and cancelling first would strand it armed.
   */
  settle(): Promise<void>;
  /** why: waits for every request provisioning or booting now; called in `dispose` after the components close and before any driver is disposed (#1200). */
  settleAcquisitions(): Promise<void>;
  /** why: the stop's order is settle, `stopCreations`, then the warm pool's drain: from here no request starts a creation or an eviction, and the rest of planning goes on until `settleAcquisitions`. */
  stopCreations(): void;
  /**
   * why: cancelling expires nothing and releases nothing: `ttlDeadline` is persisted and
   * re-armed on the next start. Without this a lease's TTL timer keeps the process alive after
   * `daemon stop`.
   */
  dispose(): void;
  waitingRequests(): readonly WaitingRequest[];
  /** why: the lease's resolution of a kind with downloads off, and a full spec whatever the worker serves, because one seed serves every mode (ADR 0090 §4). */
  resolveSeedSpec(request: {
    readonly platform: Platform;
    readonly model: string;
    readonly osVersion?: string;
    readonly imageTag?: string;
  }): Promise<VirtualSpec>;
}

export function createLeasing(options: LeasingOptions): Leasing {
  const { core } = options;
  const { decisions, registry } = core;
  const planner = new AcquisitionPlanner(core.capacity, core.claims, (spec) =>
    core.seedSettler.leaseNeedsDevice(spec),
  );
  const expiry = new LeaseExpiryScheduler(
    options.clock,
    async (leaseId, expectedDeadline) => {
      await releaseCoordinator.expire(leaseId, expectedDeadline);
    },
    options.logger,
  );
  const idleClock = new LeaseIdleClock(
    options.clock,
    options.config.lease.idleAfterMs,
    async (leaseId, isDue) => {
      await releaseCoordinator.releaseIdle(leaseId, isDue);
    },
    options.logger,
  );
  const leases = new LeaseLifecycle({
    clock: options.clock,
    eventBus: options.eventBus,
    expiryScheduler: expiry,
    idleClock,
    registry,
    ttl: { defaultMs: options.config.lease.defaultTtlMs },
  });
  const queue = new WaitQueue({
    clock: options.clock,
    idGenerator: options.idGenerator,
    priorityOf: (waiter) => waiter.options.priority ?? 0,
    onDepthChange: (depth, line) =>
      options.eventBus.emit(
        "queue.changed",
        line === "physical" ? { depth, physical: true } : { depth },
        "wait-queue",
      ),
    onTimeout: (waiter) => {
      emitLeaseRefusal(
        options.eventBus,
        {
          requestId: waiter.id,
          requester: waiter.options.requesterId,
          requestSpec: waiter.request,
          reason: "timeout",
          fleetRequestId: waiter.options.fleetRequestId,
        },
        "wait-queue",
      );
      acquisition.kick();
    },
  });
  const requests = new LeaseRequestBook<LeaseGrant>({
    decisions,
    describeFailure: options.describeFailure ?? describeUnclassifiedFailure,
    store: registry,
  });
  const acquisition: LeaseAcquisitionCoordinator = new LeaseAcquisitionCoordinator({
    warmPoolEnabled: options.config.warmPool.enabled,
    baselines: core.baselines,
    catalog: core.drivers,
    claims: core.claims,
    components: options.components,
    decisions,
    defaultImageTags: options.defaultImageTags ?? {},
    defaultModes: options.defaultModes ?? {},
    servedModes: options.servedModes ?? {},
    slimUnavailable: options.slimUnavailable,
    drivers: core.drivers,
    endLease: (leaseId) => releaseCoordinator.release(leaseId, "explicit"),
    eventBus: options.eventBus,
    idGenerator: options.idGenerator,
    leases,
    lifecycle: core.deviceLifecycle,
    modelPreferences: options.modelPreferences ?? {},
    planner,
    provisioner: core.provisioner,
    queue,
    quarantine: core.quarantine,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    maxPerRequester: options.config.lease.maxPerRequester,
    registry,
    requests,
  });
  const releaseCoordinator: LeaseReleaseCoordinator = new LeaseReleaseCoordinator({
    claims: core.claims,
    decisions,
    ...(options.leaseEndParticipants === undefined || options.leaseEndParticipants.length === 0
      ? {}
      : {
          leaseEnd: {
            clock: options.clock,
            endWaitMs: options.config.lease.endWaitMs,
            participants: options.leaseEndParticipants,
          },
        }),
    lifecycle: leases,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    // why: Called once a backgrounded reclaim has given up its claim; the warm pool can act on the
    // device from this moment (see `Core#passWarmPool`).
    notifyAvailability: () => {
      acquisition.kick();
      void core.passWarmPool();
    },
    registry,
    reclaim: core.reclaim,
  });
  const startup = new LeaseStartup({
    decisions,
    eventBus: options.eventBus,
    reconciler: new LeaseReconciler({ clock: options.clock, ender: releaseCoordinator, registry }),
    registry,
    timers: leases,
  });
  const healthMonitor =
    options.healthMonitor === false
      ? undefined
      : new LeaseHealthMonitor({
          clock: options.clock,
          config: options.config,
          decisions,
          drivers: core.drivers,
          eventBus: options.eventBus,
          lifecycle: core.deviceLifecycle,
          registry,
          releaser: {
            releaseDeviceLost: async (leaseId) => {
              await releaseCoordinator.releaseDeviceLost(leaseId);
            },
          },
        });

  const physicalDeviceWatcher = new PhysicalDeviceWatcher({
    claims: core.claims,
    clock: options.clock,
    config: options.config,
    decisions,
    drivers: core.drivers,
    kick: () => acquisition.kick(),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    registry,
    releaser: releaseCoordinator,
  });

  return {
    corePorts: {
      leaseExpirer: {
        expire: async (leaseId) => {
          await releaseCoordinator.expire(leaseId);
        },
      },
      leaseMaintenance: { acquisition, leases: releaseCoordinator },
      leaseSave: releaseCoordinator,
      notifyAvailability: () => acquisition.kick(),
      physicalDeviceReady: (deviceId) => physicalDeviceWatcher.reset(deviceId),
      warmPoolDemand: {
        get maintenanceActive() {
          return acquisition.maintenanceActive;
        },
        resolve: (request) => acquisition.resolve(request),
        waitingDemand: () => acquisition.waitingDemand(),
        defaultMode: (platform) => acquisition.defaultMode(platform),
      },
    },
    requests,
    use: {
      hold: (leaseId) => idleClock.hold(leaseId),
      read: (leaseId) => idleClock.read(leaseId),
      touch: (leaseId) => idleClock.touch(leaseId),
    },
    healthMonitor,
    physicalDeviceWatcher,
    request: async (
      request: DeviceRequest,
      requestOptions: LeaseRequestOptions,
    ): Promise<LeaseGrant> => acquisition.request(request, requestOptions),
    hasRequest: (requesterId: string, idempotencyKey: string | undefined) =>
      requests.hasRequest(requesterId, idempotencyKey),
    release: async (leaseId: string, reason: ClientReleaseReason) => {
      await releaseCoordinator.release(leaseId, reason);
    },
    releaseAll: async (reason: ClientReleaseReason) => releaseCoordinator.releaseAll(reason),
    releaseRun: async (runId: string, ownerId: string | undefined) => {
      // why: the run's waiting requests stop first, so a device a released lease frees is never granted to one of them.
      const requestIds = await acquisition.cancelRun(runId, ownerId);
      return { leaseIds: await releaseCoordinator.releaseRun(runId, ownerId), requestIds };
    },
    renew: async (leaseId: string, ttlMs?: number): Promise<LeaseRecord> =>
      releaseCoordinator.renew(leaseId, ttlMs),
    expire: async (leaseId: string) => {
      await releaseCoordinator.expire(leaseId);
    },
    holdForUpdate: async () => acquisition.holdForUpdate(),
    holdForUpdateIfIdle: async () => acquisition.holdForUpdateIfIdle(),
    releaseUpdateHold: async () => acquisition.releaseUpdateHold(),
    settleRequests: async () => startup.settleRequests(),
    reconcile: async (read: StartupRead) => {
      await startup.reconcile(read);
      physicalDeviceWatcher.recordInterrupted();
    },
    announceQueueDepth: () => {
      options.eventBus.emit("queue.changed", { depth: queue.depth }, "wait-queue");
    },
    settle: async () => {
      await physicalDeviceWatcher.settle();
      await releaseCoordinator.settleBackgroundReclaims();
    },
    settleAcquisitions: () => acquisition.settleAcquisitions(),
    stopCreations: () => acquisition.stopCreations(),
    dispose: () => {
      releaseCoordinator.dispose();
      physicalDeviceWatcher.dispose();
      expiry.dispose();
      idleClock.dispose();
    },
    get queueDepth(): number {
      return acquisition.queueDepth;
    },
    get physicalQueueDepth(): number {
      return acquisition.physicalQueueDepth;
    },
    waitingRequests: () => requests.waiting(queue.places()),
    resolveSeedSpec: (request) => acquisition.resolveSeedSpec(request),
    cancelPending: async (requesterId: string, platform?: Platform, ownerId?: string) =>
      acquisition.cancelPending(requesterId, platform, ownerId),
    pendingRequestOwner: (requesterId: string, platform?: Platform) =>
      acquisition.pendingRequestOwner(requesterId, platform),
    servesDefaultMode: (spec: DeviceSpec) => acquisition.servesDefaultMode(spec),
  };
}

function describeUnclassifiedFailure(error: unknown): LeaseRequestFailure {
  return { code: "INTERNAL", message: errorMessage(error) };
}
