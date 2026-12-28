import type { AdmissionOptions } from "../dispatch/index.js";
import { MemoryEndedLeaseIds } from "./ended-lease-ids.js";
import { EventBus } from "../bus/index.js";
import type { LeaseRecord } from "../admin/index.js";
import type { BaselineEntry } from "../contract/index.js";
import type { GatewayDownloads, MaxPerRequester } from "../core/config/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { type ProcessResult, type ProcessRunOptions } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import type { Logger } from "../ports/logging/index.js";
import type { WorkerDirectory, WorkerDispatchTarget } from "./fleet-ports.js";
import { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import type { ComponentFor } from "./fleet-download-policy.js";
import type { RequiredBackendFor } from "./fleet-request-shape.js";
import { FleetLeaseIndex } from "./lease-index.js";
import { createRoutingPolicy, type RoutingPolicy } from "./routing.js";
import {
  catalogFixture,
  deviceFixture,
  ScriptedWorkerClient,
  statusFixture,
} from "./test-support.js";
import { WorkerRegistry } from "./worker-registry.js";
import { errorMessage } from "../shared/error-message/index.js";

export const GATEWAY_PREFIX = "gw:instance-1:";

/** why: a runner whose commands answer only when the test says, as a slow policy script does. */
export class GatedRunner extends ScriptedProcessRunner {
  readonly #open: Array<(stdout: string) => void> = [];
  constructor() {
    super([]);
  }
  override run(
    command: string,
    args: readonly string[],
    options: ProcessRunOptions = {},
  ): Promise<ProcessResult> {
    this.calls.push({ args: [...args], command, options });
    return new Promise((resolve) => {
      this.#open.push((stdout) => resolve({ code: 0, stderr: "", stdout }));
      options.signal?.addEventListener(
        "abort",
        () =>
          resolve({ code: null, endedBy: "aborted", signal: "SIGKILL", stderr: "", stdout: "" }),
        { once: true },
      );
    });
  }
  answer(index: number, stdout: string): void {
    this.#open[index]?.(stdout);
  }
}

class FakeDirectory implements WorkerDirectory {
  readonly clients = new Map<string, ScriptedWorkerClient>();
  readonly unreachable = new Set<string>();
  /** why: C1 (round 2 review): a worker id in here answers `reachable: true` but `client()`
   * `undefined` -- the real window `WorkerLink#reachable`/`#client` can disagree in, between a
   * reconnecting link's `#closed` clearing and its own handshake finishing (`#client` is not
   * assigned until `start()` completes). Distinct from `unreachable` above, which models
   * `reachable: false` instead -- a different code path in `FleetLeaseCoordinator#attempt`/
   * `FleetForwarding#forwardToWorker` that no test previously exercised the *first* of the two
   * ways. */
  readonly reachableButNoClient = new Set<string>();
  readonly refreshCalls: string[] = [];
  readonly catalogRefreshCalls: string[] = [];
  readonly failingRefresh = new Set<string>();
  /** why: a worker id in here holds its view read open until the test resolves it, as a slow real read does. */
  readonly refreshGates = new Map<string, Promise<void>>();
  /** why: a test sets this to change a view as a production refresh does when the worker's state changed, e.g. a runtime the install added. */
  onRefresh:
    | ((workerId: string, options?: { readonly includeCatalog?: boolean }) => void)
    | undefined;

  add(workerId: string, client: ScriptedWorkerClient): void {
    this.clients.set(workerId, client);
  }

  target(workerId: string): WorkerDispatchTarget | undefined {
    const client = this.clients.get(workerId);
    if (client === undefined) return undefined;
    const reachable = !this.unreachable.has(workerId);
    const hasClient = reachable && !this.reachableButNoClient.has(workerId);
    return {
      client: () => (hasClient ? client.asClient() : undefined),
      reachable,
      tellDrained: async () => undefined,
      refresh: async (options) => {
        this.refreshCalls.push(workerId);
        if (options?.includeCatalog === true) this.catalogRefreshCalls.push(workerId);
        await this.refreshGates.get(workerId);
        if (this.failingRefresh.has(workerId)) throw new Error("refresh failed");
        this.onRefresh?.(workerId, options);
      },
      workerId,
    };
  }
}

/** why: stands in for the composition root's `componentFor` (I13): the gateway's tests name one backend whose images have an id of their own, `redroid-<level>`, and every other request is its version. */
export const testComponentFor: ComponentFor = (platform, requires, version) =>
  platform === "android" && requires?.includes("redroid") === true ? `redroid-${version}` : version;

/** why: stands in for the composition root's `requiredBackendFor`: the same two backends, of which only one takes an image tag. */
export const testRequiredBackendFor: RequiredBackendFor = (platform, requires) => {
  const id = ["avd", "redroid"].find((name) => requires?.includes(name));
  return platform === "android" && id !== undefined ? { id, imageTags: id === "avd" } : undefined;
};

export function buildFleet(
  overrides: {
    readonly admission?: AdmissionOptions;
    readonly downloads?: GatewayDownloads;
    readonly execTimeoutMs?: number;
    readonly leaseRequestTimeoutMs?: number;
    readonly logger?: Logger;
    readonly maxPerRequester?: MaxPerRequester;
    readonly routing?: (workers: WorkerRegistry) => RoutingPolicy;
  } = {},
) {
  const clock = new FakeClock(1_000);
  const eventBus = new EventBus(clock);
  const workers = new WorkerRegistry({
    clock,
    eventBus,
    leaseMaxTtlMs: 4 * 60 * 60_000,
    retentionMs: 24 * 60 * 60_000,
  });
  const directory = new FakeDirectory();
  const leaseIndex = new FleetLeaseIndex(GATEWAY_PREFIX);
  const coordinator = new FleetLeaseCoordinator({
    componentFor: testComponentFor,
    requiredBackendFor: testRequiredBackendFor,
    ...(overrides.admission === undefined ? {} : { admission: overrides.admission }),
    ...(overrides.downloads === undefined ? {} : { downloads: overrides.downloads }),
    clock,
    endedLeaseIds: new MemoryEndedLeaseIds({ clock: clock, retentionMs: 86_400_000 }),
    directory,
    describeFailure: (error) => ({
      code: "INTERNAL",
      message: errorMessage(error),
    }),
    leaseRequestLimits: { maxRecords: 10_000, retentionMs: 600_000 },
    eventBus,
    execTimeoutMs: overrides.execTimeoutMs ?? 11 * 60_000,
    idGenerator: {
      generate: (() => {
        let next = 1;
        return () => `${next++}`;
      })(),
    },
    leaseIndex,
    leaseRequestTimeoutMs: overrides.leaseRequestTimeoutMs ?? 5 * 60_000,
    ...(overrides.logger === undefined ? {} : { logger: overrides.logger }),
    ...(overrides.maxPerRequester === undefined
      ? {}
      : { maxPerRequester: overrides.maxPerRequester }),
    routing: overrides.routing?.(workers) ?? createRoutingPolicy("warm-then-free"),
    views: workers,
  });
  return { clock, coordinator, directory, eventBus, leaseIndex, workers };
}

export function connectWorker(
  workers: WorkerRegistry,
  workerId: string,
  overrides: {
    readonly label?: string;
    readonly models?: readonly string[];
    readonly modelClasses?: Readonly<Record<string, "phone" | "tablet" | "watch" | "tv">>;
    readonly platform?: "ios" | "android";
    readonly capacity?: ReturnType<typeof statusFixture>["capacity"];
    readonly devices?: ReturnType<typeof deviceFixture>[];
    readonly leases?: LeaseRecord[];
    readonly queueDepth?: number;
    readonly baselines?: BaselineEntry[];
    /** why: the OS versions the catalog lists; default `["26.0"]`. */
    readonly runtimes?: readonly string[];
    /** why: set, the view is read again as a refresh does, with no new connection in between. */
    readonly refreshOnly?: boolean;
    /** why: the iOS modes the catalog says this worker serves; unset, both. */
    readonly modes?: readonly ("slim" | "full")[];
    /** why: the free disk the view reports; unset, the view reports no reading. */
    readonly freeDiskBytes?: number;
    /** why: the runtimes each model pairs with, when they differ from every listed runtime. */
    readonly modelRuntimes?: Readonly<Record<string, string[]>>;
    /** why: the levels each model reaches only through an image tag (ADR 0118). */
    readonly tagOnlyRuntimes?: Readonly<Record<string, string[]>>;
    /** why: what `downloads.timeoutMs` the view reports; unset, the view reports none, as a worker not yet read. */
    readonly downloadsTimeoutMs?: number;
  } = {},
): void {
  if (overrides.refreshOnly !== true) workers.connected(workerId, overrides.label, "0.3.0");
  workers.refresh(workerId, {
    ...(overrides.baselines === undefined ? {} : { baselines: overrides.baselines }),
    capacity: overrides.capacity ?? statusFixture().capacity,
    catalog: catalogFixture([
      {
        models: [...(overrides.models ?? ["iPhone 17"])],
        ...(overrides.modelClasses === undefined ? {} : { modelClasses: overrides.modelClasses }),
        ...(overrides.modelRuntimes === undefined
          ? {}
          : { modelRuntimes: overrides.modelRuntimes }),
        ...(overrides.tagOnlyRuntimes === undefined
          ? {}
          : { tagOnlyRuntimes: overrides.tagOnlyRuntimes }),
        ...(overrides.modes === undefined ? {} : { modes: [...overrides.modes] }),
        platform: overrides.platform ?? "ios",
        runtimes: [...(overrides.runtimes ?? ["26.0"])],
      },
    ]).platforms,
    devices: overrides.devices ?? [],
    downloads: {
      policy: "on-request",
      ...(overrides.downloadsTimeoutMs === undefined
        ? {}
        : { timeoutMs: overrides.downloadsTimeoutMs }),
    },
    health: "running",
    leases: overrides.leases ?? [],
    ...(overrides.freeDiskBytes === undefined
      ? {}
      : {
          load: {
            disk: { freeBytes: overrides.freeDiskBytes, totalBytes: 1_000_000_000_000 },
            readAt: 1_000,
          },
        }),
    queueDepth: overrides.queueDepth ?? 0,
  });
}

export async function tick(times = 16): Promise<void> {
  for (let iteration = 0; iteration < times; iteration += 1) await Promise.resolve();
}

export const REQUEST = {
  physical: false,
  model: "iPhone 17",
  osVersion: "26.0",
  platform: "ios" as const,
};

export function saturatedIos(): ReturnType<typeof statusFixture>["capacity"] {
  const capacity = statusFixture().capacity;
  return { ...capacity, ios: { ...capacity.ios, maxRunning: 0 } };
}

export function roomierIos(): ReturnType<typeof statusFixture>["capacity"] {
  const capacity = statusFixture().capacity;
  return { ...capacity, ios: { ...capacity.ios, maxRunning: 3 } };
}

export function requestOptions(
  overrides: Partial<Parameters<FleetLeaseCoordinator["request"]>[1]> = {},
) {
  return {
    allowDownload: false,
    noWait: false,
    ownerId: "agent-1",
    requesterId: "agent-1",
    ...overrides,
  };
}
