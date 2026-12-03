import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E = join(REPO_ROOT, "e2e");

const CASE_START = /^[ \t]*it(?:\.each\(.*\))?\(\s*\n?\s*"((?:[^"\\]|\\.)*)"/gm;
const QUIT = `tell application id "com.apple.dt.Devices" to quit`;

/**
 * why: with `ios.simulator.headless: false` every boot runs `open -g -b com.apple.dt.Devices`
 * (`src/drivers/ios/boot-courtesies.ts`), and nothing in Simlock quits DeviceHub; a case that
 * boots one must quit it itself, and only after its `nuke`, or a boot still running starts it again.
 */
function devicehubCleanup(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(E2E).filter((file) => file.endsWith(".test.ts"))) {
    const text = readFileSync(join(E2E, name), "utf8");
    const starts = [...text.matchAll(CASE_START)];
    starts.forEach((start, index) => {
      const body = text.slice(start.index, starts[index + 1]?.index ?? text.length);
      if (!/headless: false/.test(body) || !/driver: "real"/.test(body)) return;
      const cleanup = body.slice(Math.max(0, body.lastIndexOf("} finally {")));
      const nuke = cleanup.indexOf(`"nuke"`);
      const quit = cleanup.indexOf(QUIT);
      found[`${name} > ${start[1] ?? ""}`] =
        quit === -1
          ? "never quits DeviceHub"
          : nuke !== -1 && quit > nuke
            ? "quits DeviceHub after its nuke"
            : "quits DeviceHub before its nuke";
    });
  }
  return found;
}

describe("slow lane DeviceHub cleanup", () => {
  it("every e2e case that runs a real daemon with ios.simulator.headless false quits DeviceHub in its finally, after its nuke", () => {
    expect(devicehubCleanup()).toEqual({
      "slow-ios-window.test.ts > isolates clipboard in both directions for a %s lease and after recovery, and deletes only its DeviceHub preference":
        "quits DeviceHub after its nuke",
      "slow-ios-window.test.ts > a leased simulator on a worker with ios.simulator.headless false shows in DeviceHub's main window within 30 s, the front app stays in front, and its screen streams frames with the window up":
        "quits DeviceHub after its nuke",
      "slow-ios-window.test.ts > a leased simulator on Xcode's set takes the lease's label as its name":
        "quits DeviceHub after its nuke",
    });
  });
});
