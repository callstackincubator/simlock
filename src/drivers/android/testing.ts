import { BackendRejectedError } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { BackendModule, BackendRejection, Driver } from "../../driver-api/index.js";
import type { Logger } from "../../ports/logging/index.js";
import { createPlatformDriver, type PlatformDriverShared } from "../platform/index.js";
import { testBackendModule, type TestBackendModule } from "../platform/testing.js";
export { SAVE_MARKER } from "./guest-writes.js";
export {
  ANDROID_SDK_ROOT,
  ANDROID_HOME_DIRECTORY,
  memoryAndroidSourceDatabase,
  processResult,
  userAvd,
  installedImage,
  InstallReflectingProcessRunner,
  pixelDevices,
  twoPixelDevices,
  writeDevicesXml,
  deviceDefinitionsJar,
  writeFileBytes,
  customDeviceXml,
  fitDevices,
  HOST_IMAGES,
  testLibraryProfile,
  customFitXml,
  userListing,
  answeringAvdPath,
  simlockHome,
  instanceId,
  privateAliasOf,
  avdDirectory,
  binaries,
  ok,
  WorkingDirectoryFilesystem,
} from "./test-sdk-fixtures.js";

export { androidSourceDataOwner } from "./backends/avd/index.js";

export type { FitImage, Refusal } from "./test-sdk-fixtures.js";

export {
  EmulatorExitingRunner,
  emulatorHelpListing,
  seedEmulatorLine,
  defaultWindowFlags,
  bootingAt,
  seedStages,
  guestWriteSteps,
  makingTheSeed,
  writeSeedFiles,
  androidFilesystem,
  makingASeedFrom,
  fitHarness,
  seedConfig,
  libraryHarness,
  legacyHash,
  markWriteExpectation,
  createdFromPackage,
  taggedHarness,
} from "./test-seed-harness.js";

export type { BuildProvisioner } from "./test-seed-harness.js";

export {
  bootProbes,
  adbServerPort,
  adbServerPid,
  adbRecordPath,
  scopedEnv,
  PHYSICAL_DEVICE,
  emulatorLaunchArgs,
  provisionedHarness,
  androidDriverOver,
  type AndroidTestDriver,
  createDriver,
  recordRunningAdbServer,
} from "./test-driver-harness.js";

export {
  EmulatorHost,
  RecordingRunner,
  consolePortOf,
  emptyLines,
  copyPathExpectation,
} from "./test-emulator-host.js";

export { locateSdk, withWindowsExtension, type AndroidSdkPaths } from "./sdk-paths.js";

/** why: a backend `fake` for discovery tests: a module whose backend answers with a `FakeDriver` for the id it is given, or rejects as a backend whose engine is not there. */
export function fakeBackendModule(
  id: string,
  options: {
    readonly rejectWith?: BackendRejectedError;
    /** why: when it answers a rejection, the running backend's 30 s check fails with it. */
    readonly checkFails?: () => BackendRejectedError | undefined;
    /** why: whether a lease request may name an image tag on this backend; by default it takes none. */
    readonly imageTags?: boolean;
    readonly models?: readonly string[];
  } = {},
): TestBackendModule {
  return testBackendModule({
    clock: new FakeClock(),
    fake: { availableOsVersions: ["14"], knownModels: options.models ?? ["Pixel 8"] },
    id,
    ...(options.imageTags === undefined ? {} : { imageTags: options.imageTags }),
    platform: "android",
    ...(options.checkFails === undefined ? {} : { checkFails: options.checkFails }),
    ...(options.rejectWith === undefined ? {} : { engineDown: () => options.rejectWith }),
  });
}

/** why: a worker's Android platform driver over modules a test builds, its own services faked: the default backend over a fake that lists the SDK images `images` names. */
export async function androidPlatformOver(options: {
  readonly clock: Clock;
  readonly modules: readonly BackendModule<unknown>[];
  readonly listed: readonly string[];
  readonly recorded?: readonly string[];
  readonly images?: readonly string[];
  readonly logger?: Logger;
  readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  readonly onStarted?: (backend: string) => void;
  /** why: what the platform's own driver adds to the shared parts, as `confirmReadyBeforeGrant` of Android's. */
  readonly shared?: Partial<PlatformDriverShared>;
}): Promise<{ readonly driver: Driver; readonly default: TestBackendModule }> {
  const fallback = testBackendModule({
    clock: options.clock,
    default: true,
    fake: { availableOsVersions: options.images ?? [] },
    id: "avd",
    imageTags: true,
    platform: "android",
  });
  const shared: PlatformDriverShared = {
    defaultModels: {},
    deviceRoot: "/devices/android",
    revalidateRoot: async () => undefined,
    virtualLeaseEnvironment: () => ({}),
    ...options.shared,
  };
  const built = await createPlatformDriver({
    clock: options.clock,
    listed: options.listed,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    modules: [fallback, ...options.modules],
    ...(options.onRejected === undefined ? {} : { onRejected: options.onRejected }),
    ...(options.onStarted === undefined ? {} : { onStarted: options.onStarted }),
    platform: "android",
    recorded: options.recorded ?? [],
    services: undefined,
    shared,
  });
  return { default: fallback, driver: built.driver };
}
