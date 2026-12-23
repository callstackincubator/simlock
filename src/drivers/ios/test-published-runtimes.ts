import type { FakePublishedListReader } from "../../ports/http/index.js";
import { IOS_RUNTIME_LIST_URL } from "./published-runtimes.js";

export interface ListedRuntime {
  readonly version: string;
  readonly fileSize?: unknown;
  readonly name?: string;
  readonly downloadMethod?: string;
  readonly platform?: string;
  /** why: `undefined` is a row that names none, as the real iOS 18 rows. */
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

/** why: the body is not read: the fake `plutil` answers with `appleList` whatever it is given. */
export function publishAppleList(reader: FakePublishedListReader): void {
  reader.lists.set(IOS_RUNTIME_LIST_URL, { body: "the plist" });
}
