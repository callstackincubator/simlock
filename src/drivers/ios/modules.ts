import type { BackendModule, Driver, PlatformBackend } from "../../driver-api/index.js";
import type { PlatformDriverShared } from "../platform/index.js";
import { devicectlBackendDefinition, simctlBackendDefinition } from "./definition.js";
import { iosSimctlDeviceData } from "./device-data.js";
import { iosSourceDataOwner } from "./source-data.js";
import type { IosSimctlDriver } from "./index.js";

/** why: ADR 0131 I12: what the iOS platform lends to its backend modules: the one driver, until `devicectl` (#2713) and `simctl` (#2714) each take their own part of it. */
export interface IosServices {
  readonly driver: IosSimctlDriver;
}

/** why: the channels and the lease environment both simulators and iPhones have, which the one driver already routes by the device it is given. */
function sharedParts(driver: IosSimctlDriver): Omit<PlatformBackend, "virtual" | "physical"> {
  return {
    appFiles: driver.appFiles,
    deviceTcp: driver.deviceTcp,
    input: driver.input,
    leaseEnvironment: (device) => driver.leaseEnvironment(device),
    passthrough: (tool, device, args, context) => driver.passthrough(tool, device, args, context),
    screenCapture: driver.screenCapture,
  };
}

const estimateOf = (driver: IosSimctlDriver): Driver["estimate"] =>
  ((estimate: Parameters<Driver["estimate"]>[0], spec: Parameters<Driver["estimate"]>[1]) =>
    driver.estimate(estimate as never, spec)) as Driver["estimate"];

/** why: the simulator backend is the driver's own: the device set, the simulators, the runtimes and the seeds they copy. */
function simctlBackend(driver: IosSimctlDriver): PlatformBackend {
  return {
    ...sharedParts(driver),
    virtual: {
      agentDeviceEnvironment: () => driver.agentDeviceEnvironment(),
      components: {
        find: (...args) => driver.findComponent(...args),
        footprint: (...args) => driver.componentFootprint(...args),
        install: (...args) => driver.installComponent(...args),
        list: () => driver.listComponents(),
        remove: (receipt, options) => driver.removeComponent(receipt, options),
      },
      cpuRoot: (device, processes) => driver.cpuRoot(device, processes),
      destroy: (device) => driver.destroy(device),
      destroyLegacy: (device) => driver.destroyLegacy(device),
      estimate: estimateOf(driver),
      findLegacy: (id) => driver.findLegacy(id),
      listCatalog: (options) => driver.listCatalog(options),
      listManaged: () => driver.listManaged(),
      // why: only a platform that sets `confirmReadyBeforeGrant` is asked to confirm a ready device, and iOS sets none, so its `makeReady` is asked to prepare or recover alone.
      makeReady: (device, options) =>
        driver.makeReady(device, options as Parameters<IosSimctlDriver["makeReady"]>[1]),
      nameForLease: (device, label) => driver.nameForLease(device, label),
      provision: (spec, options) => driver.provision(spec, options),
      resolveSpec: (request) => driver.resolveSpec(request),
      shutdown: (device) => driver.shutdown(device),
      slimTurnsOff: (needs) => driver.slimTurnsOff(needs),
      sources: {
        destroy: (sourceId) => driver.destroySource(sourceId),
        list: () => driver.listSources(),
        // why: one backend keeps sources on iOS today, so every source is its own.
        owns: () => true,
        save: (device) => driver.saveSource(device),
        seeds: {
          ensure: (spec) => driver.ensureSeed(spec),
          needsMake: (spec) => driver.needsSeedMake(spec),
          ...(driver.settleSeed === undefined ? {} : { settle: driver.settleSeed.bind(driver) }),
        },
      },
    },
  };
}

/** why: ADR 0131 I12: the simulator backend, the iOS platform's default: it is loaded drained where the worker does not list it, so components and cleanup of simulators on record go on. */
const simctlModule: BackendModule<IosServices> = {
  data: iosSimctlDeviceData,
  definition: simctlBackendDefinition,
  tables: [iosSourceDataOwner],
  open: ({ driver }) => {
    const loaded = async (): Promise<PlatformBackend> => simctlBackend(driver);
    return { start: loaded, startDrained: loaded };
  },
};

/** why: ADR 0131 I12: iPhones and iPads over `devicectl`: a backend with a physical part and no virtual one, so it starts with the platform and no list names it. */
const devicectlModule: BackendModule<IosServices> = {
  definition: devicectlBackendDefinition,
  open: ({ driver }) => ({
    start: async () => ({
      ...sharedParts(driver),
      physical: {
        estimate: estimateOf(driver),
        inspect: (id) => driver.inspectPhysical(id),
        listAttached: () => driver.listAttachedPhysical(),
        listPresent: (enrolled) => driver.listPresentPhysical(enrolled),
        reclaim: (device, options) => driver.reclaim(device, options),
        reclaimStrategy: (device, options) => driver.reclaimStrategy(device, options),
      },
    }),
  }),
};

/** why: the iOS platform's backends in registration order: the list a test of a new backend adds to. */
export const iosBackendModules: readonly BackendModule<IosServices>[] = [
  simctlModule,
  devicectlModule,
];

/** why: what the platform driver owns itself and lends to every iOS backend. */
export function iosShared(driver: IosSimctlDriver): PlatformDriverShared {
  return {
    advisories: () => driver.advisories(),
    defaultModels: driver.defaultModels,
    deviceRoot: driver.deviceRoot,
    passthrough: (tool, device, args, context) => driver.passthrough(tool, device, args, context),
    passthroughTools: driver.passthroughTools,
    revalidateRoot: () => driver.revalidateRoot(),
    toolVersions: () => driver.toolVersions(),
    virtualLeaseEnvironment: () => driver.virtualLeaseEnvironment(),
  };
}
