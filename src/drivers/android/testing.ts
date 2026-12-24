import { BackendRejectedError } from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import type { AndroidBackendFactory } from "./backends.js";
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

export { androidSourceDataOwner } from "./source-data.js";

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

/** why: a backend `fake` for discovery tests: a factory that starts a `FakeDriver` answering for the id it is given, or rejects as a backend whose engine is not there. */
export function fakeBackendFactory(
  id: string,
  options: {
    readonly rejectWith?: BackendRejectedError;
    /** why: whether a lease request may name an image tag on this backend; by default it takes none. */
    readonly imageTags?: boolean;
    /** why: a test reaches the fake a start made, by the backend's id. */
    readonly started?: Map<string, FakeDriver>;
    readonly models?: readonly string[];
  } = {},
): AndroidBackendFactory {
  return {
    id,
    ...(options.imageTags === undefined ? {} : { imageTags: options.imageTags }),
    start: async () => {
      if (options.rejectWith !== undefined) throw options.rejectWith;
      const started = new FakeDriver({
        availableOsVersions: ["14"],
        backend: id,
        clock: new FakeClock(),
        knownModels: options.models ?? ["Pixel 8"],
        platform: "android",
      });
      options.started?.set(id, started);
      return started;
    },
  };
}
