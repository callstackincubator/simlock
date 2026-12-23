import type { BackendModule, PlatformBackend } from "../../../../driver-api/index.js";
import type { AndroidServices } from "../../services.js";
import { unknownRedroidComponent } from "./components.js";
import { redroidBackendDefinition, redroidSettingsOf } from "./definition.js";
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
        footprint: async () => undefined,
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

/** why: ADR 0102 §1, ADR 0131 I11: the Redroid backend runs on the platform's adb, adb server, clock and ports, and reads its own settings of the section. Read once per daemon, so every start shares the one holder of its tunnels. */
export function redroidOptionsOf(services: AndroidServices): RedroidBackendOptions {
  const { context, cpus, host, memoryMiB } = redroidSettingsOf(services.config) ?? {};
  const { dnsServers, scrcpyServerPath, tcpListener, tcpStreamConnector } = services;
  return {
    adb: services.adbServer.adb,
    adbServerPort: services.adbServer.port,
    baseEnv: services.baseEnv,
    bootTimeoutMs: services.bootTimeoutMs,
    clock: services.clock,
    docker: {
      ...(context === undefined ? {} : { context }),
      ...(host === undefined ? {} : { host }),
    },
    ...(scrcpyServerPath === undefined
      ? {}
      : { filesystem: services.filesystem, scrcpyServerPath }),
    idGenerator: services.idGenerator,
    instanceId: services.instanceId,
    limits: { cpus, memoryMiB },
    ...(dnsServers === undefined ? {} : { dnsServers }),
    processRunner: services.processRunner,
    tcpProbe: services.tcpProbe,
    tunnels: {},
    ...(tcpListener === undefined ? {} : { tcpListener }),
    ...(tcpStreamConnector === undefined ? {} : { tcpStreamConnector }),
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
  open: (services) => {
    // why: B29: a Redroid container outlives the daemon like an emulator, and its serial would be lost with the server.
    services.adbServer.keepWhile(async (attached) => connectedRedroidSerials(attached).length > 0);
    const options = redroidOptionsOf(services);
    return { start: async () => redroidPlatformBackend(await startRedroidBackend(options)) };
  },
  prerequisites: {
    check: async (host) =>
      missingRedroidPrerequisites({
        baseEnv: host.env,
        docker: {
          context: redroidSettingsOf(host.section)?.context,
          host: redroidSettingsOf(host.section)?.host,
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
