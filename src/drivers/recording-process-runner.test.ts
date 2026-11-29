import { describe, expect, it } from "vitest";

import { MemoryFilesystem, ScriptedProcessRunner } from "../ports/index.js";
import { avdConfigWritten, RecordingProcessRunner } from "./recording-process-runner.js";

const ok = (stdout: string) => ({ code: 0, stderr: "", stdout });

async function recordingOf(filesystem: MemoryFilesystem, path: string): Promise<unknown> {
  return JSON.parse(await filesystem.readFile(path)) as unknown;
}

describe("RecordingProcessRunner", () => {
  it("writes one file per tool and version with each call's argv, exit code and output, machine text scrubbed", async () => {
    const filesystem = new MemoryFilesystem();
    const inner = new ScriptedProcessRunner([
      {
        match: {
          args: ["-s", "emulator-5554", "shell", "getprop"],
          command: "/sdk/platform-tools/adb",
        },
        result: { code: 0, stderr: "", stdout: "[ro.home]: [/Users/me/x]\n" },
      },
      {
        match: { args: ["devices"], command: "/sdk/platform-tools/adb" },
        result: { code: 1, stderr: "daemon not running\n", stdout: "" },
      },
      {
        match: { args: ["version"], command: "/sdk/platform-tools/adb" },
        result: ok("Android Debug Bridge version 1.0.41\nVersion 37.0.0-14910828\n"),
      },
    ]);
    const runner = new RecordingProcessRunner({
      directory: "/recordings",
      filesystem,
      inner,
      scrub: { "/Users/me": "<home>" },
    });

    await runner.run("/sdk/platform-tools/adb", ["-s", "emulator-5554", "shell", "getprop"], {
      timeoutMs: 1_000,
    });
    await runner.run("/sdk/platform-tools/adb", ["devices"], { timeoutMs: 1_000 });

    expect(await runner.flush()).toEqual(["/recordings/adb@37.0.0-14910828.json"]);
    expect(await recordingOf(filesystem, "/recordings/adb@37.0.0-14910828.json")).toEqual({
      calls: [
        {
          argv: ["-s", "emulator-5554", "shell", "getprop"],
          code: 0,
          stdout: "[ro.home]: [<home>/x]\n",
        },
        { argv: ["devices"], code: 1, stderr: "daemon not running\n", stdout: "" },
      ],
      tool: "adb",
      version: "37.0.0-14910828",
    });
  });

  it("keeps one copy of a call a poll repeats with one answer", async () => {
    const filesystem = new MemoryFilesystem();
    const boot = { match: { args: ["shell", "getprop", "sys.boot_completed"], command: "adb" } };
    const runner = new RecordingProcessRunner({
      directory: "/recordings",
      filesystem,
      inner: new ScriptedProcessRunner([
        { ...boot, result: ok("\n") },
        { ...boot, result: ok("\n") },
        { ...boot, result: ok("1\n") },
        { match: { args: ["version"], command: "adb" }, result: ok("") },
      ]),
    });

    for (let poll = 0; poll < 3; poll += 1) {
      await runner.run("adb", ["shell", "getprop", "sys.boot_completed"], { timeoutMs: 1_000 });
    }
    await runner.flush();

    expect(await recordingOf(filesystem, "/recordings/adb@unversioned.json")).toMatchObject({
      calls: [{ stdout: "\n" }, { stdout: "1\n" }],
      version: "unversioned",
    });
  });

  it("keeps every AVD's config.ini in ANDROID_AVD_HOME as it is after an avdmanager call, the other AVDs' included", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/root/first.avd");
    await filesystem.mkdirp("/root/second.avd");
    await filesystem.writeFileAtomic("/root/first.avd/config.ini", "hw.device.hash2=MD5:1\n");
    await filesystem.writeFileAtomic("/root/second.avd/config.ini", "hw.device.name=pixel_6\n");
    const create = [
      "create",
      "avd",
      "-n",
      "second",
      "-k",
      "system-images;android-35;default;arm64-v8a",
    ];
    const runner = new RecordingProcessRunner({
      directory: "/recordings",
      filesystem,
      inner: new ScriptedProcessRunner([
        { match: { args: create, command: "/sdk/bin/avdmanager" }, result: ok("") },
        { match: { args: ["--version"], command: "/sdk/bin/sdkmanager" }, result: ok("20.0\n") },
      ]),
      scrub: { "/root": "<root>" },
      written: avdConfigWritten,
    });

    await runner.run("/sdk/bin/avdmanager", create, {
      env: { ANDROID_AVD_HOME: "/root" },
      timeoutMs: 1_000,
    });
    await runner.flush();

    expect(await recordingOf(filesystem, "/recordings/avdmanager@20.0.json")).toMatchObject({
      calls: [
        {
          files: {
            "<root>/first.avd/config.ini": "hw.device.hash2=MD5:1\n",
            "<root>/second.avd/config.ini": "hw.device.name=pixel_6\n",
          },
        },
      ],
    });
  });
});
