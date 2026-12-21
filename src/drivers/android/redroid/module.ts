import type { BackendModule, PlatformBackend } from "../../../driver-api/index.js";
import type { AndroidServices } from "../services.js";
import { unknownRedroidComponent } from "./components.js";
import { redroidBackendDefinition } from "./definition.js";
import {
  isRedroidDriverData,
  readRedroidDeviceData,
  type RedroidDriverData,
  writeRedroidDeviceData,
} from "./device-data.js";
import {
  connectedRedroidSerials,
  REDROID_SAVE_REFUSAL,
  startRedroidBackend,
  type RedroidBackend,
  type RedroidBackendOptions,
} from "./backend.js";
import { missingRedroidPrerequisites } from "./prerequisites.js";

/** why: ADR 0131 §2: the flat verbs the Redroid backend builds, as the parts a platform driver routes: it has a virtual part and components, no sources and no physical part. */
export function redroidPlatformBackend(backend: RedroidBackend): PlatformBackend {
  return {
    check: backend.check,
    deviceTcp: backend.deviceTcp,
    input: backend.input,
    leaseEnvironment: backend.leaseEnvironment,
    passthrough: backend.passthrough,
    screenCapture: backend.screenCapture,
    virtual: {
      components: {
        find: backend.components.findComponent,
        footprint: () => undefined,
        install: backend.components.installComponent,
        list: backend.components.listComponents,
        remove: backend.components.removeComponent,
      },
      destroy: backend.destroy,
      estimate: backend.estimate,
      listCatalog: backend.listCatalog,
      listManaged: backend.listManaged,
      makeReady: backend.makeReady,
      provision: backend.provision,
      resolveSpec: backend.resolveSpec,
      shutdown: backend.shutdown,
    },
  };
}

/** why: ADR 0131 I11: Redroid as a module of the Android platform: a container engine the operator runs, started only while its engine answers as Linux. */
export const redroidModule: BackendModule<AndroidServices> = {
  data: {
    owns: isRedroidDriverData,
    read: readRedroidDeviceData,
    write: (database, deviceId, driverData) =>
      writeRedroidDeviceData(database, deviceId, driverData as RedroidDriverData),
  },
  definition: redroidBackendDefinition,
  open: ({ adbServer, driver }) => {
    // why: B29: a Redroid container outlives the daemon like an emulator, and its serial would be lost with the server.
    adbServer.keepWhile(async (attached) => connectedRedroidSerials(attached).length > 0);
    return {
      start: async () => {
        const options: RedroidBackendOptions = driver.redroidBackendOptions();
        return redroidPlatformBackend(await startRedroidBackend(options));
      },
    };
  },
  prerequisites: {
    check: async (host) =>
      missingRedroidPrerequisites({
        baseEnv: host.env,
        docker: {
          context: stringOf(host.section["context"]),
          host: stringOf(host.section["host"]),
        },
        hostPlatform: host.hostPlatform,
        processRunner: host.processRunner,
      }),
  },
  saveRefusal: REDROID_SAVE_REFUSAL,
  unknownComponent: unknownRedroidComponent,
};

/** why: tests: the Redroid module with its backend built by the test, so a faked engine answers instead of Docker. */
export function redroidModuleOver(start: () => Promise<RedroidBackend>): BackendModule<unknown> {
  return {
    ...redroidModule,
    open: () => ({ start: async () => redroidPlatformBackend(await start()) }),
  };
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
