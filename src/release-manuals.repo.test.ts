import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROBE_APP = "e2e/fixtures/touch-probe/ios/TouchProbe.app";

function step(manual: string, number: number): string {
  const text = readFileSync(join(REPO_ROOT, "e2e/release", manual), "utf8");
  const steps = text.slice(text.indexOf("## Steps"), text.indexOf("## Must see"));
  const start = steps.indexOf(`\n${String(number)}. `);
  const end = steps.indexOf(`\n${String(number + 1)}. `, start);
  return steps.slice(start, end === -1 ? undefined : end);
}

describe("release manual 06-passthrough", () => {
  // why: DeviceHub forwards an app's copy to the Mac, never a `simctl pbcopy` write (#2080), so a
  // device side written with `simctl pbcopy` passes with sync on and off (#2094).
  it("step 4 writes the simulator's clipboard with the touch probe's --copy, then reads the Mac's, and never with simctl pbcopy", () => {
    const text = step("06-passthrough.md", 4);
    const install = text.indexOf(`$SL simctl install <udid> ${PROBE_APP}`);
    const copy = text.indexOf(
      "$SL simctl launch --terminate-running-process <udid> dev.simlock.touch-probe --copy SIM-",
    );
    const macRead = text.indexOf("Mac `pbpaste`", copy);

    expect(existsSync(join(REPO_ROOT, PROBE_APP))).toBe(true);
    expect({
      usesSimctlPbcopy: text.includes("simctl pbcopy"),
      installsProbe: install !== -1,
      copiesWithProbeAfterInstall: copy !== -1 && copy > install,
      readsMacAfterProbeCopy: copy !== -1 && macRead > copy,
      keepsMacToSimulatorHalf:
        text.includes("echo MAC-$RANDOM | pbcopy") && text.includes("$SL simctl pbpaste <udid>"),
    }).toEqual({
      usesSimctlPbcopy: false,
      installsProbe: true,
      copiesWithProbeAfterInstall: true,
      readsMacAfterProbeCopy: true,
      keepsMacToSimulatorHalf: true,
    });
  });
});
