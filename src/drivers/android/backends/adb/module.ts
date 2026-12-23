import type { BackendModule, Driver, PlatformBackend } from "../../../../driver-api/index.js";
import { isBareShell, refuseOtherPlatform } from "../../passthrough-rules.js";
import type { AndroidServices } from "../../services.js";
import { DEFAULT_ADB_PORT } from "./default-adb-server.js";
import { adbBackendDefinition, networkDevicesOf } from "./definition.js";
import { AndroidPhysicalHandler, PHYSICAL_RECLAIM_ESTIMATE_MS } from "./physical-handler.js";

/** why: a phone is neither made nor booted, so only its reclaim takes time. */
const estimate = ((asked: Parameters<Driver["estimate"]>[0]) =>
  asked.operation === "reclaim" ? PHYSICAL_RECLAIM_ESTIMATE_MS : 0) as Driver["estimate"];

function phoneBackend(services: AndroidServices, phones: AndroidPhysicalHandler): PlatformBackend {
  const { channels } = services;
  return {
    advisories: () => phones.advisories(),
    appFiles: channels.appFiles,
    deviceTcp: channels.deviceTcp,
    input: channels.input,
    leaseEnvironment: (device) => ({
      ANDROID_ADB_SERVER_PORT: String(DEFAULT_ADB_PORT),
      ANDROID_SERIAL: device.deviceId,
    }),
    passthrough: async (_tool, device, args, context) => {
      refuseOtherPlatform(context);
      if (device?.physical !== true) {
        throw new Error("the phones' backend was asked for a command on no phone");
      }
      return await phones.passthrough(device, args, context);
    },
    physical: {
      estimate,
      inspect: (id) => phones.inspectPhysical(id),
      listAttached: () => phones.listAttachedPhysical(),
      listPresent: (enrolled) => phones.listPresentPhysical(enrolled),
      // why: the loopback ports held for a phone's tunnels are freed after its reclaim, which removes no rule: only the ports no rule points to are freed.
      reclaim: async (device) => {
        const result = await phones.reclaim(device);
        await channels.deviceTcp?.release(device);
        return result;
      },
      reclaimStrategy: () => "uninstall",
    },
    screenCapture: channels.screenCapture,
  };
}

/** why: ADR 0131 I11: phones on the default adb server: a backend with a physical part and no virtual one, so it starts with the platform and no list names it. */
export const adbModule: BackendModule<AndroidServices> = {
  definition: adbBackendDefinition,
  open: (services) => {
    const phones = new AndroidPhysicalHandler({
      adb: services.adbServer.adb,
      baseEnv: services.baseEnv,
      filesystem: services.filesystem,
      isBareShell,
      networkDevices: networkDevicesOf(services.config),
      processRunner: services.processRunner,
      tcpProbe: services.tcpProbe,
    });
    services.channels.join({
      // why: a sweep removes nothing from a phone (safety rule 1), so no phone is ever claimed for one.
      isOwn: async () => false,
      runAdb: async (device, args, timeoutMs, signal) =>
        await phones.runAdb(device, args, timeoutMs, signal),
      screenTarget: async (device, tcp) => phones.screenTargetFor(device, tcp),
      serves: (device) => device.physical,
    });
    const backend = phoneBackend(services, phones);
    return { start: async () => backend };
  },
};
