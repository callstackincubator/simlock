import {
  type BackendModule,
  type Driver,
  isPhysicalDriverDevice,
  PassthroughRefusedError,
  type PlatformBackend,
} from "../../../../driver-api/index.js";
import { assertIosTool } from "../../passthrough-refusals.js";
import type { IosServices } from "../../services.js";
import { devicectlBackendDefinition } from "./definition.js";
import { devicectlExecCommand } from "./devicectl-exec.js";
import { IosPhysicalHandler } from "./physical.js";

/** why: a reclaim uninstalls apps one by one; an iPhone is neither made nor booted. */
const RECLAIM_ESTIMATE_MS = 90_000;

const estimate = ((asked: Parameters<Driver["estimate"]>[0]) =>
  asked.operation === "reclaim" ? RECLAIM_ESTIMATE_MS : 0) as Driver["estimate"];

const passthrough: NonNullable<Driver["passthrough"]> = async (tool, device, args, context) => {
  assertIosTool(tool, context);
  if (device === undefined || !isPhysicalDriverDevice(device)) {
    throw new Error("the iPhones' backend was asked for a command on no iPhone");
  }
  if (tool !== "devicectl") {
    throw new PassthroughRefusedError(
      tool,
      "Refusing `simctl`: it serves simulators, and this lease holds a physical device. Use `devicectl`.",
    );
  }
  return devicectlExecCommand(device.deviceId, args);
};

function phoneBackend(services: IosServices, phones: IosPhysicalHandler): PlatformBackend {
  return {
    advisories: () => services.cameraAdvisories(() => phones.attachedPhones()),
    input: services.input,
    leaseEnvironment: (device) => ({ SIMLOCK_DEVICE_UDID: device.deviceId }),
    passthrough,
    physical: {
      estimate,
      inspect: (id) => phones.inspect(id),
      listAttached: () => phones.listAttached(),
      listPresent: (enrolled) => phones.listPresent(enrolled.map((entry) => entry.driverDeviceId)),
      reclaim: (device) => phones.reclaim(device),
      reclaimStrategy: () => "uninstall",
    },
    screenCapture: services.screenCapture,
  };
}

/** why: ADR 0131 I12: iPhones and iPads over `devicectl`: a backend with a physical part and no virtual one, so it starts with the platform and no list names it. */
export const devicectlModule: BackendModule<IosServices> = {
  definition: devicectlBackendDefinition,
  open: (services) => {
    const phones = new IosPhysicalHandler({
      filesystem: services.filesystem,
      idGenerator: services.idGenerator,
      invoke: services.xcrun,
      simlockHome: services.simlockHome,
    });
    services.readPhoneFacts((udid) => phones.phoneFacts(udid));
    const backend = phoneBackend(services, phones);
    return { start: async () => backend };
  },
};
