import { join } from "node:path";

import { type DeviceClass, type Driver, PassthroughRefusedError } from "../../driver-api/index.js";
import { ensureOwnedRoot, type EnsureOwnedRootOptions } from "../device-root/index.js";
import { createPlatformDriver, type PlatformDriverShared } from "../platform/index.js";
import {
  type SimctlDriverConfig,
  simctlBackendDefinition,
  simctlCleanupSection,
  simctlConfigOf,
} from "./backends/simctl/definition.js";
import { prepareSandbox, simctlForCleanup, simctlPassthrough } from "./backends/simctl/index.js";
import { runCommand } from "./command-run.js";
import type { PhoneFacts } from "./phone-screen.js";
import {
  refuseDefaultSourcesLeftovers,
  refuseOwnSetLeftovers,
  refuseXcodeSetLeftovers,
} from "./device-set-leftovers.js";
import { assertIosTool, IOS_PASSTHROUGH_TOOLS } from "./passthrough-refusals.js";
import {
  cameraAdvisoriesFor,
  configuredDeviceRoot,
  configuredDeviceSet,
  createInputFor,
  createScreenCaptureFor,
  type IosDriverOptions,
  type IosServices,
  xcodeDeviceSetPath,
} from "./services.js";
import { defaultIosDeviceRoot, type IosSection } from "./definition.js";
import { iosToolVersions } from "./tool-versions.js";

export {
  BOOTED_REFUSED_VERBS,
  BOOTED_TARGET,
  CALLER_SUPPLIED_SCOPE_FLAGS,
  IOS_DOWNLOAD_FLOOR_VERSION,
  iosSourceDataOwner,
  REFUSED_RUNTIME_OPERATION,
  REFUSED_SIMCTL_VERBS,
  SHUTDOWN_ALL_TARGET,
  type SilenceFailedFact,
  type SimulatorSlimming,
  type SlimmedFact,
  type SlimSkippedFact,
  type WindowFailedFact,
} from "./backends/simctl/index.js";
export { defaultIosDeviceRoot, iosDriverConfig, type IosSection } from "./definition.js";
export { iosDeviceDataTableOf } from "./device-data.js";
export { iosBackendModules, iosDeviceDataTable } from "./modules.js";
export { IOS_PASSTHROUGH_TOOLS } from "./passthrough-refusals.js";
export { iosPrerequisites } from "./prerequisites.js";
export type { IosDriverOptions, IosServices } from "./services.js";

/** why: the worker starts simslim with them, before this driver exists (ADR 0133 §1). */
export function iosSlimSettings(section: IosSection): Partial<SimctlDriverConfig["slim"]> {
  return simctlConfigOf(section).slim ?? {};
}

/** why: the folder the driver will name to simslim, asked for before the driver exists as above; `undefined` under Xcode's own set. */
export function iosSlimDeviceSet(
  settings: Readonly<Record<string, unknown>>,
  simlockHome: string,
): string | undefined {
  if (settings["deviceSet"] === "default") return undefined;
  const root = settings["deviceRoot"];
  return typeof root === "string" ? root : defaultIosDeviceRoot(simlockHome);
}

const IOS_DEFAULT_MODELS: Readonly<Partial<Record<DeviceClass, readonly string[]>>> = {
  phone: ["iPhone 17", "iPhone 16", "iPhone 15", "iPhone 14", "iPhone 13"],
  tablet: [
    "iPad Pro 11-inch (M5)",
    "iPad Pro 11-inch (M4)",
    "iPad Air 11-inch (M3)",
    "iPad (A16)",
    "iPad (10th generation)",
  ],
  tv: ["Apple TV 4K (3rd generation)", "Apple TV"],
  vision: ["Apple Vision Pro"],
  watch: [
    "Apple Watch Series 11 (46mm)",
    "Apple Watch Series 10 (46mm)",
    "Apple Watch Series 9 (45mm)",
  ],
};

async function refuseOppositeSetLeftovers(
  options: IosDriverOptions,
  deviceSet: "default" | "simlock",
): Promise<void> {
  if (deviceSet === "default") {
    await refuseOwnSetLeftovers(options.filesystem, join(options.simlockHome, "devices", "ios"));
    return;
  }
  await refuseDefaultSourcesLeftovers(
    options.filesystem,
    join(options.simlockHome, "devices", "ios-sources"),
  );
  if (options.coreSimulatorRoot !== undefined) {
    await refuseXcodeSetLeftovers(
      options.filesystem,
      xcodeDeviceSetPath(options),
      options.instanceId,
    );
  }
}

/**
 * why: ADR 0131 I12: Establishes the device set the platform owns before any backend can be opened:
 * a platform that had not yet proven its root would be one that can address devices it cannot prove
 * are Simlock's, and every later `--set` would be pointing at an unvalidated path. An
 * `OwnedRootError` or a `SandboxRejectedError` here is the fail-closed path -- the caller skips iOS
 * entirely rather than falling back to the machine's default device set (safety rule 9). What it
 * answers is what the backends are lent by name (`services`) and what the platform driver keeps
 * itself (`shared`).
 */
export function createIosServices(
  options: IosDriverOptions,
): Promise<{ readonly services: IosServices; readonly shared: PlatformDriverShared }> {
  return servicesOver(options, { cleanupOnly: false });
}

async function servicesOver(
  options: IosDriverOptions,
  { cleanupOnly }: { readonly cleanupOnly: boolean },
): Promise<{ readonly services: IosServices; readonly shared: PlatformDriverShared }> {
  const deviceSet = configuredDeviceSet(options);
  await prepareSandbox(options, deviceSet);
  if (!cleanupOnly) await refuseOppositeSetLeftovers(options, deviceSet);
  const rootOptions: EnsureOwnedRootOptions | undefined =
    deviceSet === "default"
      ? undefined
      : {
          filesystem: options.filesystem,
          idGenerator: options.idGenerator,
          instanceId: options.instanceId,
          mustExist: cleanupOnly,
          path: configuredDeviceRoot(options),
          platform: "ios",
          ...(options.uid === undefined ? {} : { uid: options.uid }),
          ...(options.pid === undefined ? {} : { pid: options.pid }),
        };
  const deviceRoot =
    rootOptions === undefined ? xcodeDeviceSetPath(options) : await ensureOwnedRoot(rootOptions);
  const owned = rootOptions !== undefined;
  let phoneFacts: ((udid: string) => Promise<PhoneFacts>) | undefined;
  const {
    driverConfig: _settings,
    pid: _pid,
    screenCapture: _program,
    uid: _uid,
    ...lent
  } = options;
  const services: IosServices = {
    ...lent,
    cameraAdvisories: (attachedPhones) => cameraAdvisoriesFor(options, attachedPhones),
    deviceRoot,
    input: createInputFor(options, deviceRoot, owned),
    readPhoneFacts: (read) => {
      phoneFacts = read;
    },
    rootOptions,
    screenCapture: createScreenCaptureFor(
      options,
      deviceRoot,
      owned,
      async (udid) => (await phoneFacts?.(udid)) ?? {},
    ),
    xcrun: (argv, timeoutMs) =>
      runCommand(options.processRunner, options.clock, "xcrun", argv, timeoutMs),
  };
  const sandboxed = simctlConfigOf(options.config).sandbox?.enabled === true;
  const shared: PlatformDriverShared = {
    defaultModels: IOS_DEFAULT_MODELS,
    deviceRoot,
    // why: a command that names no device comes here, or one of another platform's lease, which is refused; a device of ours goes to its backend.
    passthrough: async (tool, _device, args, context) => {
      assertIosTool(tool, context);
      if (tool === "devicectl") {
        throw new PassthroughRefusedError(
          tool,
          "Refusing `simlock devicectl`: Simlock has no local devicectl wrapper. Run `xcrun devicectl` directly, or use `device.exec` on a lease.",
        );
      }
      return await simctlPassthrough(
        tool,
        undefined,
        args,
        context,
        (scoped) => ["simctl", ...(owned ? ["--set", deviceRoot] : []), ...scoped],
        // why: a call that names no device names no lease either, so there is no folder to grant.
        sandboxed ? { grantFolder: async () => undefined } : undefined,
      );
    },
    passthroughTools: IOS_PASSTHROUGH_TOOLS,
    /**
     * why: The same call that proved the root at the start, with the same arguments, because the
     * proof *is* that call: a cheaper second check here would be a second validator, free to drift
     * from the one every start is judged by. It is asked for immediately before Simlock destroys
     * anything inside this set, since between then and startup the path can have become a symlink,
     * or a `mv` can have left the user's own device set standing where this one was. Xcode's set has
     * no owned root (ADR 0048 §2): `listManaged` proves each of its simulators by its durable mark.
     */
    revalidateRoot: async () => {
      if (rootOptions !== undefined) await ensureOwnedRoot(rootOptions);
    },
    toolVersions: () => iosToolVersions(options.processRunner),
    virtualLeaseEnvironment: () => (owned ? { SIMLOCK_IOS_DEVICE_SET: deviceRoot } : {}),
  };
  return { services, shared };
}

/** why: #2118 and ADR 0128: the driver nuke uses over a set whose platform driver was refused: it serves no lease, opens no window and no sandbox check stops it over Xcode's set, which the refused settings may ask for. */
export async function createIosCleanupDriver(options: IosDriverOptions): Promise<Driver> {
  const config = simctlCleanupSection(
    options.config,
    options.driverConfig["deviceSet"] === "default" ? "default" : "simlock",
  );
  const { services, shared } = await servicesOver({ ...options, config }, { cleanupOnly: true });
  const simulators = simctlForCleanup(services);
  const { driver } = await createPlatformDriver({
    clock: options.clock,
    listed: [simctlBackendDefinition.id],
    modules: [simulators.module],
    platform: "ios",
    recorded: [],
    services,
    shared,
  });
  return Object.assign(driver, {
    cleanupInterruptedSources: simulators.cleanupInterruptedSources,
    revalidateRoot: simulators.revalidate,
  });
}
