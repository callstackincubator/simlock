import {
  BackendRejectedError,
  type BackendModule,
  type DeviceDataTable,
  type Driver,
  type PlatformBackend,
} from "../../driver-api/index.js";
import type { PlatformDriverShared } from "../platform/index.js";
import { avdBackendDefinition } from "./definition.js";
import { androidAvdDeviceData, androidDeviceDataTableOf } from "./device-data.js";
import { consolePortsInUse, portsFromAdbDevices } from "./console-ports.js";
import type { AndroidDriver } from "./index.js";
import { avdPrerequisites } from "./prerequisites.js";
import { redroidModule } from "./redroid/index.js";
import type { AndroidServices } from "./services.js";
import { isAndroidSourceId } from "./source-data.js";

const ADB_BACKEND = "adb";

/** why: the channels and the lease environment both emulators and phones have, which the one driver already routes by the device it is given. */
function sharedParts(driver: AndroidDriver): Omit<PlatformBackend, "virtual" | "physical"> {
  return {
    appFiles: driver.appFiles,
    deviceTcp: driver.deviceTcp,
    input: driver.input,
    leaseEnvironment: (device) => driver.leaseEnvironment(device),
    passthrough: (tool, device, args, context) => driver.passthrough(tool, device, args, context),
    screenCapture: driver.screenCapture,
  };
}

const estimateOf = (driver: AndroidDriver): Driver["estimate"] =>
  ((estimate: Parameters<Driver["estimate"]>[0], spec: Parameters<Driver["estimate"]>[1]) =>
    driver.estimate(estimate as never, spec)) as Driver["estimate"];

/** why: the emulator backend is the driver's own: the AVD home, the emulators and the seeds they copy. */
function avdBackend(driver: AndroidDriver): PlatformBackend {
  return {
    ...sharedParts(driver),
    virtual: {
      components: {
        find: (component) => driver.findComponent(component),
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
      listCatalog: () => driver.listCatalog(),
      listManaged: () => driver.listManaged(),
      makeReady: (device, options) => driver.makeReady(device, options),
      provision: (spec, options) => driver.provision(spec, options),
      resolveSpec: (request) => driver.resolveSpec(request),
      shutdown: (device) => driver.shutdown(device),
      sources: {
        destroy: (sourceId) => driver.destroySource(sourceId),
        list: () => driver.listSources(),
        owns: isAndroidSourceId,
        save: (device) => driver.saveSource(device),
        seeds: {
          defaultImageTag: (spec) => driver.defaultSeedImageTag(spec),
          ensure: (spec) => driver.ensureSeed(spec),
          needsMake: (spec) => driver.needsSeedMake(spec),
          ...(driver.settleSeed === undefined ? {} : { settle: driver.settleSeed.bind(driver) }),
          settlesEarly: driver.settlesSeedsEarly,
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
  open: ({ adbServer, driver, tcpProbe }) => {
    // why: an emulator outlives the daemon: its adb `fork-server` would take the port once the server is gone, so the server stays while one of the console ports it lists is open.
    adbServer.keepWhile(async (attached) => {
      for (const port of portsFromAdbDevices(attached)) {
        if (await consolePortsInUse(tcpProbe, port)) return true;
      }
      return false;
    });
    // why: cleanup stops an emulator by its path and deletes its folder: it needs adb, not the emulator program.
    const loaded = async (): Promise<PlatformBackend> => avdBackend(driver);
    return {
      start: async () => {
        if (!driver.sdkComplete) {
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

/** why: ADR 0131 I11: phones on the default adb server: a backend with a physical part and no virtual one, so it starts with the platform and no list names it. */
export const adbModule: BackendModule<AndroidServices> = {
  definition: { id: ADB_BACKEND, platform: "android" },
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

/** why: the Android platform's backends in registration order: the list a test of a new backend adds to. */
export const androidBackendModules: readonly BackendModule<AndroidServices>[] = [
  avdModule,
  adbModule,
  redroidModule,
];

/** why: S3 and X21: the table the production daemon opens and reads is built from this list, so a module added to it brings its device data with no edit of the daemon. */
export const androidDeviceDataTable: DeviceDataTable =
  androidDeviceDataTableOf(androidBackendModules);

/** why: what the platform driver owns itself and lends to every Android backend. */
export function androidShared(driver: AndroidDriver): PlatformDriverShared {
  return {
    advisories: () => driver.advisories(),
    confirmReadyBeforeGrant: driver.confirmReadyBeforeGrant,
    defaultModels: driver.defaultModels,
    deviceRoot: driver.deviceRoot,
    dispose: () => driver.dispose(),
    passthrough: (tool, device, args, context) => driver.passthrough(tool, device, args, context),
    passthroughTools: driver.passthroughTools,
    revalidateRoot: () => driver.revalidateRoot(),
    toolVersions: () => driver.toolVersions(),
    virtualLeaseEnvironment: () => driver.virtualLeaseEnvironment(),
  };
}
