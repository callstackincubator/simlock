import type {
  BackendModule,
  Driver,
  DriverDevice,
  PlatformBackend,
  VirtualDriverDevice,
} from "../../../../driver-api/index.js";
import type { IosServices } from "../../services.js";
import { SimctlBackend } from "./backend.js";
import { simctlBackendDefinition } from "./definition.js";
import { iosSimctlDeviceData } from "./device-data.js";
import { iosSourceDataOwner } from "./source-data.js";

function simulatorBackend(services: IosServices, simulators: SimctlBackend): PlatformBackend {
  return {
    advisories: () => simulators.advisories(),
    appFiles: simulators.appFiles,
    deviceTcp: simulators.deviceTcp,
    input: services.input,
    leaseEnvironment: () => simulators.leaseEnvironment(),
    passthrough: (tool, device, args, context) =>
      simulators.passthrough(tool, device as VirtualDriverDevice | undefined, args, context),
    screenCapture: services.screenCapture,
    virtual: {
      agentDeviceEnvironment: () => simulators.agentDeviceEnvironment(),
      components: {
        available: (options) => simulators.availableComponents(options),
        find: (...args) => simulators.findComponent(...args),
        footprint: (...args) => simulators.componentFootprint(...args),
        install: (...args) => simulators.installComponent(...args),
        list: () => simulators.listComponents(),
        remove: (receipt, options) => simulators.removeComponent(receipt, options),
      },
      cpuRoot: (device, processes) => simulators.cpuRoot(device, processes),
      destroy: (device) => simulators.destroy(device),
      destroyLegacy: (device) => simulators.destroyLegacy(device),
      estimate: ((estimate: Parameters<Driver["estimate"]>[0]) =>
        simulators.estimate(estimate)) as Driver["estimate"],
      findLegacy: (id) => simulators.findLegacy(id),
      listCatalog: (options) => simulators.listCatalog(options),
      listManaged: () => simulators.listManaged(),
      // why: only a platform that sets `confirmReadyBeforeGrant` is asked to confirm a ready device, and iOS sets none, so its `makeReady` is asked to prepare or recover alone.
      makeReady: (device, options) =>
        simulators.makeReady(device, options as Parameters<SimctlBackend["makeReady"]>[1]),
      nameForLease: (device, label) => simulators.nameForLease(device, label),
      oldestRuntime: (model) => simulators.oldestRuntime(model),
      provision: (spec, options) => simulators.provision(spec, options),
      resolveSpec: (request) => simulators.resolveSpec(request),
      shutdown: (device) => simulators.shutdown(device),
      slimTurnsOff: (needs) => simulators.slimTurnsOff(needs),
      sources: {
        destroy: (sourceId) => simulators.destroySource(sourceId),
        list: () => simulators.listSources(),
        // why: one backend keeps sources on iOS today, so every source is its own.
        owns: () => true,
        save: (device) => simulators.saveSource(device),
        seeds: {
          ensure: (spec) => simulators.ensureSeed(spec),
          needsMake: (spec) => simulators.needsSeedMake(spec),
          ...(simulators.settleSeed === undefined
            ? {}
            : { settle: simulators.settleSeed.bind(simulators) }),
        },
      },
    },
  };
}

/** why: the module over a backend a caller makes: the build's, a cleanup's, or one a test watches. */
export function simctlModuleOver(
  backendOf: (services: IosServices) => SimctlBackend,
): BackendModule<IosServices> {
  return {
    data: iosSimctlDeviceData,
    definition: simctlBackendDefinition,
    open: (services) => {
      const simulators = backendOf(services);
      const backend = simulatorBackend(services, simulators);
      // why: running and drained are the same object, since the seeds, locks and boots of one device set are held once.
      let released: Promise<void> | undefined;
      const loaded = async (): Promise<PlatformBackend> => {
        await (released ??= simulators.releaseLeftoverGrants());
        return backend;
      };
      return { start: loaded, startDrained: loaded };
    },
    tables: [iosSourceDataOwner],
  };
}

/** why: ADR 0131 I12: the simulator backend, the iOS platform's default: it is loaded drained where the worker does not list it, so components and cleanup of simulators on record go on. */
export const simctlModule: BackendModule<IosServices> = simctlModuleOver(
  (services) => new SimctlBackend(services, { cleanupOnly: false }),
);

/** why: ADR 0128: the simulators of a set whose platform was refused, for nuke alone: it makes nothing, and proves each simulator ours again before it deletes it. */
export function simctlForCleanup(services: IosServices): {
  readonly module: BackendModule<IosServices>;
  readonly cleanupInterruptedSources: () => Promise<void>;
  readonly revalidate: (device?: DriverDevice) => Promise<void>;
} {
  const simulators = new SimctlBackend(services, { cleanupOnly: true });
  return {
    cleanupInterruptedSources: () => simulators.cleanupInterruptedSources(),
    module: simctlModuleOver(() => simulators),
    revalidate: (device) => simulators.revalidate(device),
  };
}
