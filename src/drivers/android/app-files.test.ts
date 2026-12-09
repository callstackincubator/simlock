import { describe, expect, it } from "vitest";

import { AppFilesError } from "../../driver-api/io/app-files/index.js";
import type { ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { androidFilesystem, binaries, createDriver, EmulatorExitingRunner } from "./testing.js";

const APP = "com.acme.app";
const FOLDER = "/data/local/tmp/simlock-app-files";
const ARCHIVE = "/worker/archive.tar";
const emulator = {
  address: "emulator-5586",
  deviceId: "simlock_one",
  driverData: { avdName: "simlock_one", configHash: "h", port: 5586, serial: "emulator-5586" },
  physical: false,
} as const;
const ok = { code: 0, stderr: "", stdout: "" };
const adb = (...args: string[]) => ({
  args: ["-P", "5038", "-s", "emulator-5586", ...args],
  command: binaries.adb,
});

async function rig(steps: ScriptedProcessExpectation[], size = 4096) {
  const filesystem = await androidFilesystem();
  await filesystem.mkdirp("/worker");
  await filesystem.writeFileAtomic(ARCHIVE, "x".repeat(size));
  const runner = new EmulatorExitingRunner(steps);
  const driver = await createDriver(filesystem, runner);
  const write = (to: string, signal = new AbortController().signal) =>
    driver.appFiles.write(emulator, { app: APP, archive: ARCHIVE, to }, signal);
  return { runner, write };
}

const probe = { match: adb("shell", "run-as", APP, "sh", "-c", ":"), result: ok };
const prepare = {
  match: adb("shell", `rm -rf '${FOLDER}' && mkdir -p '${FOLDER}' && chmod 755 '${FOLDER}'`),
  result: ok,
};
const push = { match: adb("push", ARCHIVE, `${FOLDER}/archive.tar`), result: ok };
const readable = { match: adb("shell", "chmod", "644", `${FOLDER}/archive.tar`), result: ok };
const extract = (to: string) => ({
  match: adb(
    "shell",
    "run-as",
    APP,
    "sh",
    "-c",
    `'mkdir -p '"'"'${to}'"'"' && cd '"'"'${to}'"'"' && tar -x -f '"'"'${FOLDER}/archive.tar'"'"''`,
  ),
  result: ok,
});
const cleanup = { match: adb("shell", `rm -rf '${FOLDER}'`), result: ok };

describe("the Android driver's copy into an app", () => {
  it("pushes the archive to the shared folder, extracts it as the app into the path, removes the folder after a failure too, skips the push for an empty archive, and refuses an unknown app, a build that is not debuggable and an adb failure", async () => {
    const copied = await rig([probe, prepare, push, readable, extract("Documents/x"), cleanup]);
    await copied.write("Documents/x");
    expect(copied.runner.calls.map((call) => call.args.at(-1))).toContain(`rm -rf '${FOLDER}'`);

    const empty = await rig([probe], 1024);
    await empty.write(".");
    expect(empty.runner.calls).toHaveLength(1);

    const refusals: [string, ScriptedProcessExpectation[], string, string][] = [
      [
        "an unknown app",
        [{ ...probe, result: { code: 1, stderr: `run-as: unknown package: ${APP}`, stdout: "" } }],
        "UNKNOWN_APP",
        "",
      ],
      [
        "a build that is not debuggable",
        [
          {
            ...probe,
            result: { code: 1, stderr: `run-as: package not debuggable: ${APP}`, stdout: "" },
          },
        ],
        "APP_FILES_FAILED",
        "not debuggable",
      ],
      [
        "a failed extract, which still removes the folder",
        [
          probe,
          prepare,
          push,
          readable,
          { ...extract("."), result: { code: 1, stderr: "tar: bad archive", stdout: "" } },
          cleanup,
        ],
        "APP_FILES_FAILED",
        "bad archive",
      ],
    ];
    for (const [claim, steps, code, message] of refusals) {
      const run = await rig(steps);
      const failure = await run.write(".").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, claim).toBeInstanceOf(AppFilesError);
      expect((failure as AppFilesError).code, claim).toBe(code);
      expect((failure as AppFilesError).message, claim).toContain(message);
    }
    expect(refusals).toHaveLength(3);
  });
});
