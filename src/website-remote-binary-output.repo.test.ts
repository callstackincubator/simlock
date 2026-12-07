import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGES = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "website/src/content/docs/docs/using-devices",
);
const read = (page: string) => readFileSync(join(PAGES, page), "utf8");

const paragraph = (text: string, start: string) =>
  text.split(/\n\n/).find((part) => part.startsWith(start)) ?? "";

// why: a remote `simlock adb` or `simlock simctl` streams its output as text, so `> home.png`
// writes a broken PNG; the website says so until the fix ships.
describe("the website's remote binary output caveat", () => {
  it("names the corruption and both routes to the file in run-commands, and limits build-and-run's redirect to the worker", () => {
    const runCommands = read("run-commands.mdx");
    const start = runCommands.indexOf("## Run commands through a gateway or a farm URL");
    const rest = runCommands.slice(start + 1);
    const section = runCommands.slice(start, start + 1 + Math.max(rest.indexOf("\n## "), 0));
    const check = paragraph(read("build-and-run.mdx"), '**Check:** `simlock simctl io "$UDID"');

    expect(start).toBeGreaterThan(-1);
    expect(check).not.toBe("");
    expect({
      corruption: /`simlock adb` and `simlock simctl` corrupt binary stdout/.test(section),
      android: section.includes(
        'simlock adb shell "screencap -p /sdcard/s.png && base64 /sdcard/s.png" | base64 -d > home.png',
      ),
      iosScreenshot: section.includes('simlock simctl io "$UDID" screenshot home.png'),
      iosFetch: section.includes("simlock files get home.png -o home.png"),
      env: /`SIMLOCK_URL`[^.]*`SIMLOCK_TOKEN`[^.]*`simlock files get`/.test(
        paragraph(section, "If you use `--gateway`"),
      ),
      checkLimitsToWorker: /worker's own machine only/.test(check),
      checkLinks: check.includes(
        "(/simlock/docs/using-devices/run-commands#run-commands-through-a-gateway-or-a-farm-url)",
      ),
    }).toEqual({
      corruption: true,
      android: true,
      iosScreenshot: true,
      iosFetch: true,
      env: true,
      checkLimitsToWorker: true,
      checkLinks: true,
    });
  });
});
