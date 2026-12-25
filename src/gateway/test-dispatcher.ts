import { MemoryEndedLeaseIds } from "./ended-lease-ids.js";
import { createAlerts } from "../alerts/index.js";
import { EventBus } from "../bus/index.js";
import type { AlertDestination, GatewayDownloads } from "../core/config/index.js";
import { testConfig } from "../core/testing.js";
import type { EventHistoryHandle } from "../history/index.js";
import { ringEventHistory } from "../history/testing.js";
import { DispatchError, type DispatchSession, type UpdateControl } from "../dispatch/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import type { WebhookPoster } from "../ports/http/index.js";
import { FakeWebhookPoster } from "../ports/http/testing.js";
import type { HandoverOperations, HandoverRecord, TokenOperations } from "../auth/index.js";
import { isGatewayOwnEventName } from "./worker-link.js";
import { GatewayDispatcher, type GatewayDispatcherOptions } from "./dispatcher.js";
import { MemoryDrainStore } from "./drain-store.js";
import type { AdmissionOptions } from "./admission.js";
import { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import { testComponentFor, testRequiredBackendFor } from "./test-fleet.js";
import type { WorkerDirectory, WorkerDispatchTarget } from "./fleet-ports.js";
import { indexLiveLeases } from "../daemon/live-leases.js";
import { FleetLeaseIndex } from "./lease-index.js";
import { createRoutingPolicy } from "./routing.js";
import type { RolloutFleet } from "./test-fleet-rollout.js";
import { ScriptedWorkerClient } from "./test-support.js";
import { WorkerRegistry } from "./worker-registry.js";
import { errorMessage } from "../shared/error-message/index.js";

export const gatewayConfig = testConfig(
  {
    capacity: { strategy: "fixed", config: { maxRunning: 4 } },
    lease: { maxTtlMs: 3_600_000 },
  },
  "gateway",
);

interface FakeTokenRecord {
  readonly id: string;
  readonly label?: string;
  readonly role?: "agent" | "operator";
}

class FakeTokens implements TokenOperations {
  constructor(private readonly records: readonly FakeTokenRecord[] = []) {}

  readonly created: string[] = [];
  readonly revoked: string[] = [];

  async create(role: "agent" | "operator" | "worker", label?: string, expiresInMs?: number) {
    this.created.push(role);
    return {
      record: {
        createdAt: 1,
        hash: "unused",
        id: "tok_1",
        role,
        ...(label === undefined ? {} : { label }),
        ...(expiresInMs === undefined ? {} : { expiresAt: 1 + expiresInMs }),
      },
      secret: "slk_secret",
    };
  }

  async verify(): Promise<undefined> {
    return undefined;
  }

  async list() {
    return [
      { createdAt: 1, hash: "unused", id: "tok_1", role: "worker" as const },
      ...this.records.map((record) => ({
        createdAt: 1,
        hash: "unused",
        role: "agent" as const,
        ...record,
      })),
    ];
  }

  async revoke(id: string) {
    this.revoked.push(id);
    return (await this.list()).find((record) => record.id === id);
  }
}

class FakeHandovers implements HandoverOperations {
  readonly records: HandoverRecord[] = [];

  async create(lease: { leaseId: string; grantedAt: number; ownerId: string }) {
    const record: HandoverRecord = {
      id: `hov_${String(this.records.length + 1)}`,
      hash: "unused",
      leaseId: lease.leaseId,
      leaseGrantedAt: lease.grantedAt,
      ownerId: lease.ownerId,
      createdAt: 1_000,
    };
    this.records.push(record);
    return { record, secret: `slk_handover_${String(this.records.length)}` };
  }

  async verify(): Promise<undefined> {
    return undefined;
  }

  async list(): Promise<HandoverRecord[]> {
    return this.records;
  }

  async remove(): Promise<void> {}

  async removeForOwner(): Promise<void> {}
}

export const GATEWAY_REQUESTER_PREFIX = "gw:instance-1:";

export const GATEWAY_HOST = { arch: "x64", os: "Linux", osVersion: "6.8.0", tools: [] };

class FakeDirectory implements WorkerDirectory {
  readonly clients = new Map<string, ScriptedWorkerClient>();
  readonly refreshCalls: string[] = [];
  /** why: the workers whose refresh asked for the catalog, baselines and config read as well. */
  readonly catalogRefreshCalls: string[] = [];
  /** why: what a worker reports when the gateway reads its view again; none leaves the view as it is; it may take a tick, as a real read does. */
  readonly onRefresh = new Map<string, () => void | Promise<void>>();

  /** why: the workers the gateway told their drain answer, in order. */
  readonly drainTold: string[] = [];
  /** why: how a worker's `tellDrained` ends; none ends it at once, one the test holds or never ends shows what the command waits for. */
  readonly onTellDrained = new Map<string, () => Promise<void>>();

  add(workerId: string, client: ScriptedWorkerClient): void {
    this.clients.set(workerId, client);
  }

  target(workerId: string): WorkerDispatchTarget | undefined {
    const client = this.clients.get(workerId);
    if (client === undefined) return undefined;
    return {
      client: () => client.asClient(),
      reachable: true,
      tellDrained: async () => {
        this.drainTold.push(workerId);
        await this.onTellDrained.get(workerId)?.();
      },
      refresh: async (options) => {
        this.refreshCalls.push(workerId);
        if (options?.includeCatalog === true) this.catalogRefreshCalls.push(workerId);
        await this.onRefresh.get(workerId)?.();
      },
      workerId,
    };
  }
}

// why: the gateway's own update coordinator, scripted.
class ScriptedUpdate {
  readonly requests: unknown[] = [];
  progress: ReturnType<GatewayDispatcherOptions["update"]["state"]> = {
    lastUpdateFailure: null,
    latestVersion: null,
    update: null,
  };

  async request(input: unknown) {
    this.requests.push(input);
    return { ...this.progress, resolved: "0.4.0", started: true, upToDate: false };
  }

  state() {
    return this.progress;
  }

  async restart() {}
}

export function harness(
  options: {
    readonly admission?: AdmissionOptions;
    readonly downloads?: GatewayDownloads;
    readonly eventHistory?: Pick<EventHistoryHandle, "replay" | "replayPage" | "status">;
    readonly historyPath?: string;
    readonly tokenRecords?: readonly FakeTokenRecord[];
    readonly nodeVersion?: string;
    readonly withoutTokens?: boolean;
    readonly http?: (typeof gatewayConfig)["http"];
    readonly health?: "starting" | "running" | "failed";
    readonly load?: ConstructorParameters<typeof GatewayDispatcher>[0]["load"];
    /** why: the daemon's composition of the rollout's skips and halt into the gateway's `status.get`; none leaves the option out. */
    readonly autoUpdate?: GatewayDispatcherOptions["autoUpdate"];
    /** why: the daemon's update control over the harness's own registry, directory and clock; none leaves the option out. */
    readonly updateControl?: (fleet: RolloutFleet) => UpdateControl;
    /** why: real alerts over a fake poster, wired as `testDestination`; none leaves the option out. */
    readonly alertDestinations?: readonly AlertDestination[];
    /** why: replaces the fake poster behind `alertDestinations`, for a case that needs a real connection. */
    readonly webhookPoster?: WebhookPoster;
  } = {},
) {
  const clock = new FakeClock(1_000);
  const logSink = new MemoryLogSink();
  const eventBus = new EventBus(clock);
  const workers = new WorkerRegistry({
    clock,
    drainStore: new MemoryDrainStore(),
    eventBus,
    leaseMaxTtlMs: gatewayConfig.lease.maxTtlMs,
    retentionMs: 24 * 60 * 60_000,
  });
  const tokens = new FakeTokens(options.tokenRecords);
  const handovers = new FakeHandovers();
  const closedUplinkTokens: string[] = [];
  const directory = new FakeDirectory();
  const leaseIndex = new FleetLeaseIndex(GATEWAY_REQUESTER_PREFIX);
  const coordinator = new FleetLeaseCoordinator({
    componentFor: testComponentFor,
    requiredBackendFor: testRequiredBackendFor,
    ...(options.admission === undefined ? {} : { admission: options.admission }),
    ...(options.downloads === undefined ? {} : { downloads: options.downloads }),
    clock,
    endedLeaseIds: new MemoryEndedLeaseIds({ clock: clock, retentionMs: 86_400_000 }),
    directory,
    describeFailure: (error) => ({
      code: "INTERNAL",
      message: errorMessage(error),
    }),
    leaseRequestLimits: { maxRecords: 10_000, retentionMs: 600_000 },
    maxPerRequester: { android: 1, ios: 1 },
    eventBus,
    execTimeoutMs: gatewayConfig.gateway.execTimeoutMs,
    leaseRequestTimeoutMs: gatewayConfig.gateway.leaseRequestTimeoutMs,
    idGenerator: {
      generate: (() => {
        let next = 1;
        return () => `${next++}`;
      })(),
    },
    leaseIndex,
    routing: createRoutingPolicy("warm-then-free"),
    views: workers,
  });
  const poster = new FakeWebhookPoster();
  const alerts =
    options.alertDestinations === undefined
      ? undefined
      : createAlerts({
          clock,
          destinations: options.alertDestinations,
          eventBus,
          idGenerator: { generate: () => "sample-id" },
          logger: new JsonLinesLogger({ clock, module: "alerts", sink: logSink }),
          poster: options.webhookPoster ?? poster,
          isRelayedName: (name) => !isGatewayOwnEventName(name),
          version: "9.9.9",
          workerLabel: () => undefined,
        });
  const update = new ScriptedUpdate();
  const dispatcher = new GatewayDispatcher({
    nodeVersion: options.nodeVersion ?? "99.0.0",
    awaitReady: async () => {},
    latestVersion: () => null,
    update,
    clock,
    closeUplinksForToken: async (tokenId) => {
      closedUplinkTokens.push(tokenId);
    },
    config: options.http === undefined ? gatewayConfig : { ...gatewayConfig, http: options.http },
    coordinator,
    directory,
    eventBus,
    eventHistory: options.eventHistory ?? ringEventHistory(eventBus),
    ...(options.historyPath === undefined ? {} : { historyPath: options.historyPath }),
    health: () => options.health ?? "running",
    version: "0.0.0-test",
    host: GATEWAY_HOST,
    ...(options.load === undefined ? {} : { load: options.load }),
    ...(options.autoUpdate === undefined ? {} : { autoUpdate: options.autoUpdate }),
    ...(options.updateControl === undefined
      ? {}
      : {
          updateControl: options.updateControl({
            clock,
            coordinator,
            directory,
            eventBus,
            workers,
          }),
        }),
    leaseIndex,
    errorCode: (error) => (error instanceof DispatchError ? error.code : undefined),
    logger: new JsonLinesLogger({ clock, module: "gateway", sink: logSink }),
    ...(alerts === undefined ? {} : { testDestination: (name) => alerts.test(name) }),
    ...(options.withoutTokens === true ? {} : { handovers, tokens }),
    liveLeases: indexLiveLeases(leaseIndex, clock, clock.now(), 60_000),
    workers,
  });
  return {
    alerts,
    poster,
    clock,
    logSink,
    closedUplinkTokens,
    coordinator,
    directory,
    dispatcher,
    eventBus,
    handovers,
    leaseIndex,
    tokens,
    update,
    workers,
  };
}

export function session(overrides: Partial<DispatchSession> = {}): DispatchSession {
  return {
    manageEventSubscription: () => "sub_1",
    principal: "operator-1",
    role: "admin",
    via: "socket",
    ...overrides,
  };
}
