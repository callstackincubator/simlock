import { BackendRejectedError } from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import type { AndroidBackendFactory } from "./backends.js";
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
  bootingAt,
  seedStages,
  makingTheSeed,
  makingTheSeedAgain,
  writeSeedFiles,
  androidFilesystem,
  makingASeedFrom,
  fitHarness,
  seedConfig,
  libraryHarness,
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
  options: { readonly rejectWith?: BackendRejectedError } = {},
): AndroidBackendFactory {
  return {
    id,
    start: async () => {
      if (options.rejectWith !== undefined) throw options.rejectWith;
      return new FakeDriver({ backend: id, clock: new FakeClock(), platform: "android" });
    },
  };
}
