import type { FakePublishedListReader } from "../../ports/http/index.js";

/** why: spelled out here, not imported: only the simctl backend's own files may import where it reads the list. */
const IOS_RUNTIME_LIST_URL =
  "https://devimages-cdn.apple.com/downloads/xcode/simulators/index2.dvtdownloadableindex";

export interface ListedRuntime {
  readonly version: string;
  readonly fileSize?: unknown;
  readonly name?: string;
  readonly downloadMethod?: string;
  readonly platform?: string;
  /** why: `undefined` is a row that names none, as the real iOS 18 rows, which Xcode 27 refuses. */
  readonly architectures?: readonly string[] | undefined;
  readonly hostRequirements?: Readonly<Record<string, string>>;
}

/** why: Apple's list as `plutil` prints it, cut to the fields a row of the real list had on 2026-12-23. */
export function appleList(rows: readonly ListedRuntime[]): string {
  return JSON.stringify({
    downloadables: rows.map((row) => ({
      architectures: ["arm64"],
      category: "simulator",
      contentType: "cryptexDiskImage",
      downloadMethod: "mobileAsset",
      fileSize: 8 * 1024 ** 3,
      name: `iOS ${row.version} Simulator Runtime`,
      platform: "com.apple.platform.iphoneos",
      simulatorVersion: { buildUpdate: "22F77", version: row.version },
      ...row,
      version: "18.5.0.0",
    })),
    refreshInterval: 86_400,
    version: "2",
  });
}

/** why: four rows as Apple's list had them on 2026-12-24, whole: iOS 18 names no architecture, and 26.0 has a universal and an arm64 image. */
export const APPLE_ROWS = JSON.stringify({
  downloadables: [
    {
      category: "simulator",
      contentType: "cryptexDiskImage",
      dictionaryVersion: 2,
      downloadMethod: "mobileAsset",
      fileSize: 8_858_598_681,
      identifier: "com.apple.dmg.iPhoneSimulatorSDK18_5",
      name: "iOS 18.5 Simulator Runtime",
      platform: "com.apple.platform.iphoneos",
      simulatorVersion: { buildUpdate: "22F77", version: "18.5" },
      version: "18.5.0.0",
    },
    {
      category: "simulator",
      contentType: "cryptexDiskImage",
      dictionaryVersion: 2,
      downloadMethod: "mobileAsset",
      fileSize: 8_858_413_428,
      identifier: "com.apple.dmg.iPhoneSimulatorSDK18_6",
      name: "iOS 18.6 Simulator Runtime",
      platform: "com.apple.platform.iphoneos",
      simulatorVersion: { buildUpdate: "22G86", version: "18.6" },
      version: "18.6.0.0",
    },
    {
      architectures: ["arm64", "x86_64"],
      category: "simulator",
      contentType: "cryptexDiskImage",
      dictionaryVersion: 2,
      downloadMethod: "mobileAsset",
      fileSize: 10_066_611_438,
      identifier: "com.apple.dmg.iPhoneSimulatorSDK26_0",
      name: "iOS 26.0 Simulator Runtime",
      platform: "com.apple.platform.iphoneos",
      simulatorVersion: { buildUpdate: "23A343", version: "26.0" },
      version: "26.0.0.0",
    },
    {
      architectures: ["arm64"],
      category: "simulator",
      contentType: "cryptexDiskImage",
      dictionaryVersion: 2,
      downloadMethod: "mobileAsset",
      fileSize: 7_986_028_446,
      identifier: "com.apple.dmg.iPhoneSimulatorSDK26_0_arm64",
      name: "iOS 26.0 Simulator Runtime",
      platform: "com.apple.platform.iphoneos",
      simulatorVersion: { buildUpdate: "23A343", version: "26.0" },
      version: "26.0.0.0",
    },
  ],
  refreshInterval: 86_400,
  version: "2",
});

/** why: the body is not read: the fake `plutil` answers with `appleList` whatever it is given. */
export function publishAppleList(reader: FakePublishedListReader): void {
  reader.lists.set(IOS_RUNTIME_LIST_URL, { body: "the plist" });
}
