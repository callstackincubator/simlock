import { EventBus } from "../bus/index.js";
import { loadConfig, type Config } from "../core/config/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import type {
  FleetLease,
  FleetLeases,
  GatewayContext,
  GatewayModule,
  ModuleFinding,
  ModuleTokenRecord,
  ModuleTokens,
  ModuleTwoWayRelay,
  OptionalModuleDefinition,
  WorkerContext,
  WorkerHooks,
  WorkerModule,
  WorkerView,
} from "./index.js";

export interface FakeModuleConfig {
  readonly greeting: string;
}

export interface FakeModuleOptions {
  readonly name: string;
  readonly capabilityName?: string;
  readonly state?: string;
  readonly hooks?: WorkerHooks;
  readonly findings?: () => readonly ModuleFinding[] | Promise<readonly ModuleFinding[]>;
  readonly relayTarget?: WorkerModule["relayTarget"];
  readonly mount?: WorkerModule["mount"];
  readonly loadError?: Error;
  readonly onCreate?: (ctx: WorkerContext<FakeModuleConfig>) => void;
  readonly gateway?: FakeGatewaySide;
}

export interface FakeGatewaySide {
  readonly loadError?: Error;
  readonly createError?: Error;
  readonly module?: GatewayModule;
  readonly onCreate?: (ctx: GatewayContext<FakeModuleConfig>) => void;
}

export interface FakeModule {
  readonly definition: OptionalModuleDefinition<FakeModuleConfig>;
  loads: number;
  creates: number;
  gatewayLoads: number;
  gatewayCreates: number;
  readonly gatewayContexts: GatewayContext<FakeModuleConfig>[];
  readonly contexts: WorkerContext<FakeModuleConfig>[];
}

export function fakeModule(options: FakeModuleOptions): FakeModule {
  const fake: FakeModule = {
    contexts: [],
    creates: 0,
    gatewayContexts: [],
    gatewayCreates: 0,
    gatewayLoads: 0,
    definition: {
      config: {
        defaults: { greeting: "hello" },
        gatewayKeys: [],
        validator: (value, path, warn) => {
          const section = value as Record<string, unknown>;
          for (const key of Object.keys(section)) {
            if (key !== "greeting") warn(`Unknown config key: "${path}.${key}"`);
          }
          return { greeting: section["greeting"] ?? "hello" };
        },
      },
      ...(options.gateway === undefined
        ? {}
        : {
            loadGateway: () => {
              const side = options.gateway;
              fake.gatewayLoads += 1;
              if (side?.loadError !== undefined) return Promise.reject(side.loadError);
              return Promise.resolve({
                createGateway: (ctx: GatewayContext<FakeModuleConfig>): GatewayModule => {
                  fake.gatewayCreates += 1;
                  if (side?.createError !== undefined) throw side.createError;
                  fake.gatewayContexts.push(ctx);
                  side?.onCreate?.(ctx);
                  return side?.module ?? {};
                },
              });
            },
          }),
      loadWorker: () => {
        fake.loads += 1;
        if (options.loadError !== undefined) return Promise.reject(options.loadError);
        return Promise.resolve({
          createWorker: (ctx: WorkerContext<FakeModuleConfig>): WorkerModule => {
            fake.creates += 1;
            fake.contexts.push(ctx);
            options.onCreate?.(ctx);
            return {
              capability: {
                name: options.capabilityName ?? options.name,
                read: () => Promise.resolve({ state: options.state ?? "available" }),
              },
              ...(options.findings === undefined ? {} : { findings: options.findings }),
              ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
              ...(options.mount === undefined ? {} : { mount: options.mount }),
              ...(options.relayTarget === undefined ? {} : { relayTarget: options.relayTarget }),
            };
          },
        });
      },
      name: options.name,
    },
    loads: 0,
  };
  return fake;
}

// why: secrets are `secret-<n>`, and a revoked one stops verifying, as in the real store.
export function fakeModuleTokens(): ModuleTokens {
  const records = new Map<string, { record: ModuleTokenRecord; secret: string }>();
  let next = 1;
  return {
    create: (role, label) => {
      const id = `tok_${String(next)}`;
      const entry = {
        record: {
          createdAt: 1,
          hash: "unused",
          id,
          role,
          ...(label === undefined ? {} : { label }),
        },
        secret: `secret-${String(next)}`,
      };
      next += 1;
      records.set(id, entry);
      return Promise.resolve(entry);
    },
    list: () => Promise.resolve([...records.values()].map(({ record }) => record)),
    revoke: (id) => {
      const removed = records.get(id)?.record;
      records.delete(id);
      return Promise.resolve(removed);
    },
    verify: (secret) =>
      Promise.resolve([...records.values()].find((entry) => entry.secret === secret)?.record),
  };
}

export interface FakeWorkerContext<C> {
  readonly ctx: WorkerContext<C>;
  readonly clock: FakeClock;
  readonly processRunner: ScriptedProcessRunner;
  readonly processSupervisor: FakeProcessSupervisor;
}

export async function fakeWorkerContext<C>(name: string, config: C): Promise<FakeWorkerContext<C>> {
  const clock = new FakeClock(1_000);
  const processRunner = new ScriptedProcessRunner([]);
  const processSupervisor = new FakeProcessSupervisor();
  const daemonConfig: Config = await loadConfig({
    filesystem: new MemoryFilesystem(),
    systemStats: new FakeSystemStats({ cpuCount: 4, totalRamBytes: 16 * 1024 ** 3 }),
  });
  const bus = new EventBus(clock);
  return {
    clock,
    ctx: {
      cancelPending: () => Promise.resolve(undefined),
      clock,
      config,
      daemonConfig,
      dataDirectory: "/tmp/simlock-fake",
      enabledByDefault: false,
      environment: {},
      events: { subscribe: (event, handler) => bus.subscribe(event, handler) },
      filesystem: new MemoryFilesystem(),
      instanceId: "fake-worker",
      leaseEnvironment: {},
      logger: new NoopLogger(),
      name,
      nodePath: "/usr/bin/node",
      nodeVersion: "22.0.0",
      hostPlatform: "linux",
      platforms: ["ios"],
      processRunner,
      processSupervisor,
      registry: { snapshot: { devices: [], leases: [] } },
      deviceTcp: {
        connect: () => Promise.reject(new Error("no device port in a fake context")),
        reverse: () => Promise.reject(new Error("no device port in a fake context")),
        supports: () => false,
        supportsEmulatorPort: () => false,
        deviceNoun: () => undefined,
        connectEmulatorPort: () => Promise.reject(new Error("no device port in a fake context")),
      },
      leaseUse: { hold: () => () => undefined, touch: () => undefined },
      inputs: {
        leaseInput: () =>
          Promise.resolve({
            input: { unavailable: "no input in a fake context" },
            release: () => undefined,
          }),
      },
      screens: {
        openScreen: () => Promise.reject(new Error("no screen in a fake context")),
        screenAvailability: () => Promise.resolve([]),
      },
      tcpProbe: new FakeTcpProbe(),
    },
    processRunner,
    processSupervisor,
  };
}

export interface FakeGatewayContext<C> {
  readonly clock: FakeClock;
  readonly ctx: GatewayContext<C>;
  readonly relayed: { readonly workerId: string; readonly url: string; readonly tenant: string }[];
  // why: plays the gateway's index dropping a lease, as a relayed `lease.released` does.
  removeLease(entry: FleetLease): void;
}

export async function fakeGatewayContext<C>(
  name: string,
  config: C,
  facts: {
    readonly serving?: readonly WorkerView[];
    readonly relay?: (request: Request) => Response;
    readonly relayTwoWay?: (
      request: Request,
      workerId: string,
    ) => Promise<Response | ModuleTwoWayRelay>;
  } = {},
): Promise<FakeGatewayContext<C>> {
  const clock = new FakeClock(1_000);
  const daemonConfig: Config = await loadConfig({
    filesystem: new MemoryFilesystem(),
    systemStats: new FakeSystemStats({ cpuCount: 4, totalRamBytes: 16 * 1024 ** 3 }),
  });
  const serving = facts.serving ?? [];
  const removedListeners: ((entry: FleetLease) => void)[] = [];
  const leases: FleetLeases = {
    all: (): readonly FleetLease[] => [],
    onRemoved: (listener) => {
      removedListeners.push(listener);
    },
    resolve: () => undefined,
  };
  const relayed: FakeGatewayContext<C>["relayed"][number][] = [];
  return {
    clock,
    ctx: {
      cancelPending: () => Promise.resolve(undefined),
      clock,
      config,
      daemonConfig,
      grantedDevices: () => [],
      instanceId: "gw-test",
      leases,
      logger: new NoopLogger(),
      name,
      relay: (workerId, request, tenant) => {
        relayed.push({ tenant, url: request.url, workerId });
        return Promise.resolve(facts.relay?.(request) ?? new Response("{}"));
      },
      relayTwoWay: (workerId, request) =>
        facts.relayTwoWay?.(request, workerId) ??
        Promise.resolve(new Response(null, { status: 501 })),
      requesterPrefix: "gw:gw-test:",
      serving: () => serving,
      startedAt: clock.now(),
      worker: (id) => serving.find((view) => view.id === id),
      workers: () => serving,
    },
    relayed,
    removeLease: (entry) => {
      for (const listener of removedListeners) listener(entry);
    },
  };
}
