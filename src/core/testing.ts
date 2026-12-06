import { describe, expect, it } from "vitest";

import type { EventBus } from "../bus/index.js";
import type { Clock } from "../ports/clock/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import {
  NodeSqliteOpener,
  type SqliteOpener,
  type SqliteSchemaOwner,
} from "../ports/storage/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { openStateDatabase, type StateDatabase } from "../state/index.js";
import { ComponentInstaller } from "./component-installer.js";
import { type Config, configFromLayers, type ConfigOverrides, type DaemonMode } from "./config.js";
import { type DeviceDataTable, DiskSpaceGuard, type Driver } from "./driver.js";
import { fakeDeviceDataTable } from "./fake-driver.js";
import { DriverCatalog } from "./driver-catalog.js";
import type { Platform } from "./domain.js";
import { Registry, type RegistryOptions } from "./registry.js";
import { baselinesOwner } from "./baselines-schema.js";
import { registryOwner } from "./registry-schema.js";
import { warmPoolOwner } from "./warm-pool/index.js";
import { SerializedDecision } from "./serialized-decision.js";
import type { CapacityLimits, ResourceStrategyOptions } from "./capacity/index.js";

/**
 * why: Test-only: fakes and test wiring other modules' tests use. Only a `*.test.ts` file or a
 * `test-*.ts` helper may import this file, and `pnpm lint` enforces it. Anything production code
 * also uses belongs on `index.ts`.
 */
export { capacityChangedPayload } from "./capacity/index.js";
export {
  type CapacityLimits,
  createCapacityStrategy,
  type ResourceStrategyOptions,
} from "./capacity/index.js";
export { readyTransitionUpdate } from "./driver.js";
export { FakeDeviceTcp } from "./fake-device-tcp.js";
export { FakeInputFactory } from "./fake-device-input.js";
export { FakeDriver, fakeDeviceDataTable } from "./fake-driver.js";
export { driverContract, type DriverContractSubject } from "./test-driver-contract.js";
export type { FakeDriverOptions } from "./fake-driver.js";
export { QuarantineCoordinator } from "./quarantine-coordinator.js";

const GIBIBYTE = 1024 ** 3;

// why: built from the loader's own defaults, so a key added to the config reaches every fixture without an edit; a test names only the values it depends on.
export function testConfig(overrides: ConfigOverrides = {}, role: DaemonMode = "worker"): Config {
  return configFromLayers(
    {},
    {
      overrides,
      role,
      systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * GIBIBYTE }),
    },
  ).config;
}

// why: capacity is a union of strategies, so a spread cannot merge it; a test names the limits it depends on and every other key of the resource strategy keeps the loader's default.
export function testResourceCapacity(overrides: {
  readonly limits?: Partial<CapacityLimits>;
  readonly ramBudget?: Partial<ResourceStrategyOptions["ramBudget"]>;
}): Config["capacity"] {
  const capacity = testConfig().capacity;
  if (capacity.strategy !== "resource")
    throw new Error("the default capacity strategy is resource");
  return {
    strategy: "resource",
    config: {
      ...capacity.config,
      limits: { ...capacity.config.limits, ...overrides.limits },
      ramBudget: { ...capacity.config.ramBudget, ...overrides.ramBudget },
    },
  };
}

export function testComponentWiring<
  Components extends Pick<ComponentInstaller, "claimProvision" | "install"> = ComponentInstaller,
>(options: {
  readonly clock: Clock;
  readonly drivers: readonly Driver[];
  readonly eventBus: Pick<EventBus, "emit">;
  readonly registry: Pick<Registry, "deleteComponent" | "recordComponent" | "snapshot">;
  readonly components?: Components | undefined;
}): {
  readonly components: Components | ComponentInstaller;
  readonly decisions: SerializedDecision;
  readonly filesystem: MemoryFilesystem;
} {
  const decisions = new SerializedDecision();
  const filesystem = new MemoryFilesystem();
  return {
    components:
      options.components ??
      new ComponentInstaller({
        clock: options.clock,
        decisions,
        diskSpace: new DiskSpaceGuard(),
        drivers: new DriverCatalog(options.drivers),
        eventBus: options.eventBus,
        filesystem,
        registry: options.registry,
        timeoutMs: 1_200_000,
      }),
    decisions,
    filesystem,
  };
}

export const fakeDeviceDataTables: ReadonlyMap<Platform, DeviceDataTable> = new Map([
  ["android", fakeDeviceDataTable],
  ["ios", fakeDeviceDataTable],
]);

// why: the real adapter on SQLite's in-memory database, whatever path the state module asks for.
const memorySqlite: SqliteOpener = {
  open: (_path, options) => new NodeSqliteOpener().open(":memory:", options),
};

export function openMemoryState(owners: readonly SqliteSchemaOwner[]): Promise<StateDatabase> {
  return openStateDatabase({
    dataDirectory: "/memory",
    filesystem: new MemoryFilesystem(),
    logger: new NoopLogger(),
    oldFiles: [],
    owners,
    sqlite: memorySqlite,
    upgradeStep: "",
  });
}

export function openTestState(): Promise<StateDatabase> {
  return openMemoryState([registryOwner, warmPoolOwner, baselinesOwner, fakeDeviceDataTable]);
}

export function describeDeviceDataTable(
  name: string,
  table: DeviceDataTable,
  examples: readonly [unknown, unknown, ...unknown[]],
): void {
  describe(`DeviceDataTable ${name}`, () => {
    it("reads back each example it was written with, a second write replaces the first, and a missing id is refused", async () => {
      const state = await openMemoryState([table]);
      const [first, second] = examples;
      for (const [index, example] of examples.entries()) {
        const id = `dev_${String(index)}`;
        table.write(state.database, id, example);
        const read = table.read(state.database, id);
        expect(read).toStrictEqual(example);
      }
      table.write(state.database, "dev_replace", first);
      table.write(state.database, "dev_replace", second);
      expect(table.read(state.database, "dev_replace")).toStrictEqual(second);
      expect(() => table.read(state.database, "dev_missing")).toThrow();
      state.close();
    });
  });
}

const registryStates = new WeakMap<Registry, StateDatabase>();

// why: the daemon hands the registry and the warm pool one `state.db` handle, so a test engine takes the registry's.
export function testStateOf(registry: Registry): StateDatabase {
  const state = registryStates.get(registry);
  if (state === undefined) throw new Error("this registry was not loaded by loadTestRegistry");
  return state;
}

export async function loadTestRegistry(
  options: Omit<RegistryOptions, "deviceData" | "state"> & {
    readonly state?: StateDatabase | undefined;
  },
): Promise<Registry> {
  const state = options.state ?? (await openTestState());
  const registry = await Registry.load({ ...options, deviceData: fakeDeviceDataTables, state });
  registryStates.set(registry, state);
  return registry;
}
