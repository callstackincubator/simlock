import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import { AdbTools } from "./adb-tools.js";

// why: AdbTools is a part of a decomposed module (ADR 0063 §2), and `runOrThrow`'s message reaches
// every caller that quotes a failed tool; no recording holds a failed adb or avdmanager call.
describe("AdbTools", () => {
  it.each([
    ["stderr", { stderr: "error: device offline\n", stdout: "" }],
    ["stdout", { stderr: "", stdout: "error: device offline\n" }],
  ])(
    "ends a failed command's message at the tool's text, without its trailing newline, when the text is on %s",
    async (_stream, output) => {
      const tools = new AdbTools({
        adb: "/sdk/adb",
        adbServerPort: 5038,
        baseEnv: {},
        clock: new FakeClock(),
        deviceRoot: "/devices/android",
        emulator: "/sdk/emulator",
        processRunner: new ScriptedProcessRunner([
          { match: { args: ["devices"], command: "/sdk/adb" }, result: { code: 1, ...output } },
        ]),
      });

      await expect(
        tools.runOrThrow("/sdk/adb", ["devices"], { timeoutMs: 1_000 }),
      ).rejects.toMatchObject({
        message: "/sdk/adb devices failed: error: device offline",
        name: "DriverCrashError",
      });
    },
  );
});
