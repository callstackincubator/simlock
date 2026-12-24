import {
  BackendRejectedError,
  type BackendModule,
  type BackendSeeds,
  type Driver,
  type DriverDevice,
  type Platform,
  type PlatformBackend,
  type VirtualDriverDevice,
} from "../../driver-api/index.js";
import { FakeDriver, type FakeDriverOptions } from "../../driver-api/testing.js";
import type { Clock } from "../../ports/clock/index.js";
import type { SqliteDatabase, SqliteSchemaOwner } from "../../ports/storage/index.js";

/**
 * why: Test-only: a backend of a platform with a table of its own, which a test lists to prove that a backend is a folder and its registration lines (ADR 0131 §3). Only a `*.test.ts` file, a `test-*.ts` helper or another `testing.ts` may import this file.
 */
export interface TestBackendOptions {
  readonly id: string;
  readonly platform: Platform;
  readonly clock: Clock;
  /** why: the parts the backend has; the virtual part is the default. */
  readonly parts?: { readonly virtual?: boolean; readonly physical?: boolean };
  readonly default?: true;
  readonly imageTags?: boolean;
  /** why: what `baseline save` answers for a device of a backend whose virtual part keeps no sources; absent, the backend keeps sources. */
  readonly saveRefusal?: string;
  /** why: how the fake behind the verbs is set up (models, runtimes, phones). */
  readonly fake?: Partial<Omit<FakeDriverOptions, "clock" | "platform" | "backend">>;
  /** why: the prefix of the component ids this backend owns, as `redroid-` is an engine's; absent, a backend that is the default owns every id and another owns none. */
  readonly componentPrefix?: string;
  /** why: when it answers an error, a listing of the backend's devices fails with it. */
  readonly listFails?: () => Error | undefined;
  /** why: when set, `start` rejects with it, as a backend whose engine is down. */
  readonly rejects?: () => BackendRejectedError | undefined;
  /** why: the seeds the backend's sources keep, which `FakeDriver` has none of; a backend that keeps sources has them only when this is given. */
  readonly seeds?: BackendSeeds;
  /** why: a listing of the backend's devices waits for it, so a test moves the world while a listing runs. */
  readonly listWait?: Promise<unknown>;
  /** why: when it answers a rejection, the 30 s check of the running backend fails with it, as an engine that stopped; the backend has an engine to check only when this is given. */
  readonly checkFails?: () => BackendRejectedError | undefined;
  /** why: a test over a registry whose table is the fake driver's keeps the fake's own `driverData`, which that table stores; the backend's table is then never written. */
  readonly keepFakeData?: true;
  /** why: when it answers an error, the verbs that ask the backend's engine (resolve, provision, find and install a component) fail with it, as an engine that stopped between two checks. */
  readonly verbFails?: () => Error | undefined;
  /** why: I14: the noun the backend's definition declares for its devices, as Redroid's "a Redroid device"; absent, it declares none. */
  readonly deviceNoun?: string;
  /** why: which source ids the backend says it made; absent, it claims every id. */
  readonly ownsSource?: (sourceId: string) => boolean;
  /** why: the backend's own words for a component it does not know, as Redroid's; absent, it has none and the platform's refusal stands. */
  readonly unknownComponent?: true;
  /** why: when set, both `start` and the drained start reject with it, as a backend whose engine is down: it serves no device of its own either way. */
  readonly engineDown?: () => BackendRejectedError | undefined;
}

export interface TestBackendModule extends BackendModule<unknown> {
  /** why: the fake whose verbs the backend answers, so a test scripts and reads it. */
  readonly fake: FakeDriver;
  readonly table: SqliteSchemaOwner;
  /** why: how many times the platform driver started this backend, drained or not. */
  readonly started: {
    readonly running: number;
    readonly drained: number;
    readonly disposed: number;
  };
}

const DATA_KEYS = new Set(["serial", "testBackend"]);

/** why: what a test backend stores of its devices, in its own table. */
interface TestBackendData {
  readonly serial: string;
  readonly testBackend: string;
}

export function testBackendModule(options: TestBackendOptions): TestBackendModule {
  const { id, platform } = options;
  const hasVirtual = options.parts?.virtual !== false;
  const hasPhysical = options.parts?.physical === true;
  const fake = new FakeDriver({
    ...options.fake,
    backend: id,
    clock: options.clock,
    imageTags: options.imageTags ?? false,
    platform,
  });
  const name = `${id.replaceAll("-", "_")}_test_device_data`;
  const table: SqliteSchemaOwner = {
    migrations: [`CREATE TABLE ${name} (device_id TEXT PRIMARY KEY, serial TEXT NOT NULL) STRICT`],
    name,
    version: 1,
  };
  const counts = { disposed: 0, drained: 0, running: 0 };
  const verbFailure = () => {
    const failure = options.verbFails?.();
    if (failure !== undefined) throw failure;
  };
  const prefix = options.componentPrefix ?? "";
  const ownsAny = options.default === true || options.componentPrefix !== undefined;
  const own = <Device extends DriverDevice>(device: Device): Device =>
    options.keepFakeData === true
      ? device
      : {
          ...device,
          driverData: { serial: device.deviceId, testBackend: id } satisfies TestBackendData,
        };
  // fallow-ignore-next-line complexity -- one test harness builder; each option is a plain pass-through to a part of the fake backend.
  const backend = (): PlatformBackend => ({
    ...(fake.appFiles === undefined ? {} : { appFiles: fake.appFiles }),
    ...(fake.deviceTcp === undefined ? {} : { deviceTcp: fake.deviceTcp }),
    ...(fake.input === undefined ? {} : { input: fake.input }),
    ...(fake.screenCapture === undefined ? {} : { screenCapture: fake.screenCapture }),
    ...(options.fake?.passthrough === undefined
      ? {}
      : {
          passthrough: (tool, device, args, context) =>
            fake.passthrough(tool, device, args, context),
        }),
    ...(options.checkFails === undefined
      ? {}
      : {
          check: async () => {
            const failure = options.checkFails?.();
            if (failure !== undefined) throw failure;
          },
        }),
    dispose: async () => {
      counts.disposed += 1;
    },
    leaseEnvironment: (device) => fake.leaseEnvironment(device),
    ...(hasPhysical
      ? {
          physical: {
            estimate: (estimate, spec) => fake.estimate(estimate as never, spec) as never,
            inspect: async (deviceId) => fake.inspectPhysical(deviceId),
            listAttached: async () => fake.listAttachedPhysical(),
            listPresent: async (enrolled) => fake.listPresentPhysical(enrolled),
            reclaim: async (device, reclaim) => fake.reclaim(device, reclaim),
            reclaimStrategy: (device, reclaim) => fake.reclaimStrategy(device, reclaim),
          },
        }
      : {}),
    ...(hasVirtual
      ? {
          virtual: {
            cpuRoot: (device, processes) => fake.cpuRoot(device, processes),
            destroy: async (device) => fake.destroy(device),
            estimate: fake.estimate.bind(fake) as Driver["estimate"],
            listCatalog: async (catalog) => fake.listCatalog(catalog),
            listManaged: async () => {
              await options.listWait;
              const failure = options.listFails?.();
              if (failure !== undefined) throw failure;
              return fake.listManaged();
            },
            components: {
              available: async () => fake.availableComponents(),
              find: async (component) => {
                verbFailure();
                return fake.findComponent(component);
              },
              footprint: async (component) => fake.componentFootprint(component),
              install: async (component, install) => {
                verbFailure();
                return fake.installComponent(component, install);
              },
              list: async (list) => fake.listComponents(list),
              remove: async (receipt, remove) => fake.removeComponent(receipt, remove),
            },
            makeReady: async (device, ready) => own(await fake.makeReady(device, ready)),
            provision: async (spec, provision) => {
              verbFailure();
              return own(await fake.provision(spec, provision));
            },
            resolveSpec: async (request) => {
              verbFailure();
              return fake.resolveSpec(request);
            },
            shutdown: async (device) => fake.shutdown(device),
            ...(options.saveRefusal === undefined
              ? {
                  sources: {
                    destroy: async (sourceId) => fake.destroySource(sourceId),
                    list: async () => fake.listSources(),
                    owns: options.ownsSource ?? (() => true),
                    save: async (device: VirtualDriverDevice) => fake.saveSource(device),
                    ...(options.seeds === undefined ? {} : { seeds: options.seeds }),
                  },
                }
              : {}),
          },
        }
      : {}),
  });
  return {
    ...(hasVirtual && options.saveRefusal !== undefined
      ? { saveRefusal: options.saveRefusal }
      : {}),
    data: {
      owns: (driverData) =>
        typeof driverData === "object" &&
        driverData !== null &&
        (driverData as Record<string, unknown>)["testBackend"] === id,
      read: (database: SqliteDatabase, deviceId) => {
        const row = database
          .prepare(`SELECT serial FROM ${name} WHERE device_id = ?`)
          .get(deviceId) as { serial: string } | undefined;
        return row === undefined ? undefined : { serial: row.serial, testBackend: id };
      },
      write: (database: SqliteDatabase, deviceId, driverData) => {
        const data = driverData as Record<string, unknown>;
        if (
          typeof data["serial"] !== "string" ||
          !Object.keys(data).every((key) => DATA_KEYS.has(key))
        ) {
          throw new Error(`Invalid ${id} driver data for device ${deviceId}`);
        }
        database
          .prepare(
            `INSERT INTO ${name} (device_id, serial) VALUES (?, ?)
             ON CONFLICT (device_id) DO UPDATE SET serial = excluded.serial`,
          )
          .run(deviceId, data["serial"]);
      },
    },
    definition: {
      ...(options.default === true ? { default: true as const } : {}),
      ...(options.deviceNoun === undefined ? {} : { deviceNoun: options.deviceNoun }),
      id,
      platform,
      ...(hasVirtual
        ? {
            virtual: {
              // why: ids no other backend owns are the default's, and a backend that is not the default owns none.
              components: {
                idFor: (version: string) => `${prefix}${version}`,
                owns: (component: string) => component.startsWith(prefix) && ownsAny,
                ownsReceipt: (receipt: Readonly<Record<string, string>>) =>
                  options.componentPrefix === undefined
                    ? ownsAny
                    : (receipt["version"] ?? "").startsWith(prefix),
                versionOf: (component: string) => component.slice(prefix.length),
              },
              imageTags: options.imageTags ?? false,
            },
          }
        : {}),
    },
    fake,
    ...(options.unknownComponent === true
      ? { unknownComponent: (component: string) => new Error(`Unknown component ${component}`) }
      : {}),
    open: () => ({
      start: async () => {
        const rejection = options.engineDown?.() ?? options.rejects?.();
        if (rejection !== undefined) throw rejection;
        counts.running += 1;
        return backend();
      },
      startDrained: async () => {
        const down = options.engineDown?.();
        if (down !== undefined) throw down;
        counts.drained += 1;
        return backend();
      },
    }),
    started: {
      get disposed() {
        return counts.disposed;
      },
      get drained() {
        return counts.drained;
      },
      get running() {
        return counts.running;
      },
    },
    table,
    tables: [table],
  };
}
