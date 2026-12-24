import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "website/src/content/docs/docs/worker/redroid.mdx",
);

function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  const end = text.indexOf("\n## ", start + 1);
  return start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
}

// why: the Redroid backend runs on the Android driver's adb (`android/modules.ts`), and the driver does not
// start without one: `discoverSdk` (drivers/android/index.ts) throws `SdkMissingError` when
// `locateSdk` finds adb under no SDK root and nowhere on the daemon's PATH. An adb alone is
// enough: only the `avd` backend asks for the emulator and the command-line tools (#2400).
describe("worker/redroid setup guide (#2400)", () => {
  it("Before you start has a bullet saying adb (platform-tools) must be on the daemon's PATH or in an Android SDK, and that the rest of the SDK is not needed", () => {
    const before = section(readFileSync(PAGE, "utf8"), "Before you start");
    const adbBullet =
      before.split("\n").find((line) => line.startsWith("- ") && /`adb`/.test(line)) ?? "";

    expect({
      hasSection: before !== "",
      namesPlatformTools: adbBullet.includes("platform-tools"),
      onDaemonsPath: /daemon's `PATH`/.test(adbBullet),
      orInAnAndroidSdk: /\bAndroid SDK\b/.test(adbBullet),
      restOfSdkNotNeeded: /rest of the (Android )?SDK[^.]*\bnot needed\b/i.test(adbBullet),
    }).toEqual({
      hasSection: true,
      namesPlatformTools: true,
      onDaemonsPath: true,
      orInAnAndroidSdk: true,
      restOfSdkNotNeeded: true,
    });
  });
});
