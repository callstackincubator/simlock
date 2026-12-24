import {
  BackendRejectedError,
  type BackendModule,
  type Driver,
  type PlatformBackend,
} from "../../../../driver-api/index.js";
import { PassthroughRules } from "../../passthrough-rules.js";
import type { AndroidServices } from "../../services.js";
import { AvdBackend } from "./backend.js";
import { consolePortsInUse, portsFromAdbDevices } from "./console-ports.js";
import { avdBackendDefinition } from "./definition.js";
import { androidAvdDeviceData } from "./device-data.js";
import { avdPrerequisites } from "./prerequisites.js";
import { androidSourceDataOwner, isAndroidSourceId } from "./source-data.js";

const estimateOf = (backend: AvdBackend): Driver["estimate"] =>
  ((estimate: Parameters<Driver["estimate"]>[0], spec: Parameters<Driver["estimate"]>[1]) =>
    backend.estimate(estimate as never, spec)) as Driver["estimate"];

function platformBackend(services: AndroidServices, backend: AvdBackend): PlatformBackend {
  const { adbServer, channels } = services;
  const rules = new PassthroughRules({ adb: adbServer.adb, adbServerPort: adbServer.port });
  return {
    advisories: () => backend.advisories(),
    appFiles: channels.appFiles,
    deviceTcp: channels.deviceTcp,
    input: channels.input,
    leaseEnvironment: (device) => backend.leaseEnvironment(device),
    passthrough: async (_tool, device, args, context) =>
      await rules.passthrough(device, args, context),
    screenCapture: channels.screenCapture,
    virtual: {
      components: {
        available: (options) => backend.availableComponents(options),
        find: (component) => backend.findComponent(component),
        footprint: (...args) => backend.componentFootprint(...args),
        install: (...args) => backend.installComponent(...args),
        list: () => backend.listComponents(),
        remove: (receipt, options) => backend.removeComponent(receipt, options),
      },
      cpuRoot: (device, processes) => backend.cpuRoot(device, processes),
      destroy: (device) => backend.destroy(device),
      destroyLegacy: (device) => backend.destroyLegacy(device),
      estimate: estimateOf(backend),
      findLegacy: (id) => backend.findLegacy(id),
      listCatalog: () => backend.listCatalog(),
      listManaged: () => backend.listManaged(),
      makeReady: (device, options) => backend.makeReady(device, options),
      provision: (spec, options) => backend.provision(spec, options),
      resolveSpec: (request) => backend.resolveSpec(request),
      shutdown: (device) => backend.shutdown(device),
      sources: {
        destroy: (sourceId) => backend.destroySource(sourceId),
        list: () => backend.listSources(),
        owns: isAndroidSourceId,
        save: (device) => backend.saveSource(device),
        seeds: {
          defaultImageTag: (spec) => backend.defaultSeedImageTag(spec),
          ensure: (spec) => backend.ensureSeed(spec),
          needsMake: (spec) => backend.needsSeedMake(spec),
          ...(backend.settleSeed === undefined ? {} : { settle: backend.settleSeed }),
          settlesEarly: true,
        },
      },
    },
  };
}

/** why: ADR 0131 I11: the emulator backend, the Android platform's default: its SDK components and seeds answer for a worker that does not list it. */
export const avdModule: BackendModule<AndroidServices> = {
  data: androidAvdDeviceData,
  definition: avdBackendDefinition,
  prerequisites: avdPrerequisites,
  tables: [androidSourceDataOwner],
  open: (services) => {
    const { adbServer, sdk, tcpProbe } = services;
    // why: an emulator outlives the daemon: its adb `fork-server` would take the port once the server is gone, so the server stays while one of the console ports it lists is open.
    adbServer.keepWhile(async (attached) => {
      for (const port of portsFromAdbDevices(attached)) {
        if (await consolePortsInUse(tcpProbe, port)) return true;
      }
      return false;
    });
    // why: one backend for the listed start and the drained one: they share the device locks, the console ports and the seeds being made.
    const backend = new AvdBackend(services);
    const parts = platformBackend(services, backend);
    // why: cleanup stops an emulator by its path and deletes its folder: it needs adb, not the emulator program.
    const loaded = async (): Promise<PlatformBackend> => {
      await backend.reattachRunningEmulators();
      return parts;
    };
    return {
      start: async () => {
        if (sdk.partial === true) {
          throw new BackendRejectedError(
            "sdk-incomplete",
            "the Android SDK lacks the emulator or the command-line tools",
          );
        }
        return loaded();
      },
      startDrained: loaded,
    };
  },
};
