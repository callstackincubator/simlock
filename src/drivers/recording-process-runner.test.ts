import { join } from "node:path/posix";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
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
        match: { args: ["--context", "gone", "info"], command: "docker" },
        result: { code: 1, stderr: "context not found: open /Users/me/.docker/x\n", stdout: "" },
      },
      {
        match: { args: ["version"], command: "/sdk/platform-tools/adb" },
        result: ok("Android Debug Bridge version 1.0.41\nVersion 37.0.0-14910828\n"),
      },
      {
        match: { args: ["--version"], command: "docker" },
        result: ok("Docker version 29.6.2, build dfc4efb\n"),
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
    await runner.run("docker", ["--context", "gone", "info"], { timeoutMs: 1_000 });

    expect(await runner.flush()).toEqual([
      join("/recordings", "adb@37.0.0-14910828.json"),
      join("/recordings", "docker@29.6.2.json"),
    ]);
    expect(await recordingOf(filesystem, join("/recordings", "docker@29.6.2.json"))).toEqual({
      calls: [
        {
          argv: ["--context", "gone", "info"],
          code: 1,
          stderr: "context not found: open <home>/.docker/x\n",
          stdout: "",
        },
      ],
      tool: "docker",
      version: "29.6.2",
    });
    expect(await recordingOf(filesystem, join("/recordings", "adb@37.0.0-14910828.json"))).toEqual({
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

    expect(
      await recordingOf(filesystem, join("/recordings", "adb@unversioned.json")),
    ).toMatchObject({
      calls: [{ stdout: "\n" }, { stdout: "1\n" }],
      version: "unversioned",
    });
  });

  it("keeps every AVD's config.ini in ANDROID_AVD_HOME as it is after an avdmanager call, the other AVDs' included", async () => {
    const filesystem = new MemoryFilesystem();
    const root = join("/root");
    await filesystem.mkdirp(join(root, "first.avd"));
    await filesystem.mkdirp(join(root, "second.avd"));
    await filesystem.writeFileAtomic(
      join(root, "first.avd", "config.ini"),
      "hw.device.hash2=MD5:1\n",
    );
    await filesystem.writeFileAtomic(
      join(root, "second.avd", "config.ini"),
      "hw.device.name=pixel_6\n",
    );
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
      scrub: { [root]: "<root>" },
      written: avdConfigWritten,
    });

    await runner.run("/sdk/bin/avdmanager", create, {
      env: { ANDROID_AVD_HOME: root },
      timeoutMs: 1_000,
    });
    await runner.flush();

    expect(
      await recordingOf(filesystem, join("/recordings", "avdmanager@20.0.json")),
    ).toMatchObject({
      calls: [
        {
          files: {
            [join("<root>", "first.avd", "config.ini")]: "hw.device.hash2=MD5:1\n",
            [join("<root>", "second.avd", "config.ini")]: "hw.device.name=pixel_6\n",
          },
        },
      ],
    });
  });

  it("adds to a recording already there: calls of other argv are kept, this run's answer replaces one of the same argv", async () => {
    const filesystem = new MemoryFilesystem();
    const path = join("/recordings", "adb@37.0.0.json");
    await filesystem.mkdirp("/recordings");
    await filesystem.writeFileAtomic(
      path,
      JSON.stringify({
        calls: [
          { argv: ["devices"], code: 0, stdout: "old\n" },
          { argv: ["shell", "pm", "path", "android"], code: 0, stdout: "package:/x\n" },
        ],
        tool: "adb",
        version: "37.0.0",
      }),
    );
    const runner = new RecordingProcessRunner({
      directory: "/recordings",
      filesystem,
      inner: new ScriptedProcessRunner([
        { match: { args: ["devices"], command: "adb" }, result: ok("new\n") },
        { match: { args: ["version"], command: "adb" }, result: ok("Version 37.0.0\n") },
      ]),
    });

    await runner.run("adb", ["devices"], { timeoutMs: 1_000 });
    await runner.flush();

    expect(await recordingOf(filesystem, path)).toMatchObject({
      calls: [
        { argv: ["shell", "pm", "path", "android"], stdout: "package:/x\n" },
        { argv: ["devices"], stdout: "new\n" },
      ],
    });
  });

  it("flushes while a spawned child still runs, and records the child at the flush after it ends", async () => {
    const filesystem = new MemoryFilesystem();
    const inner = new ScriptedProcessRunner([
      { hangs: true, match: { args: ["-avd", "simlock"], command: "emulator" } },
      {
        match: { args: ["-version"], command: "emulator" },
        result: ok("Android emulator version 36.5.11.0\n"),
      },
    ]);
    const runner = new RecordingProcessRunner({ directory: "/recordings", filesystem, inner });

    const child = runner.spawn("emulator", ["-avd", "simlock"]);

    // why: a flush that waits on the running child would never settle; the timer turns that into a wrong value, not a test timeout.
    expect(
      await Promise.race([
        runner.flush(),
        new Promise((resolve) =>
          setTimeout(() => resolve("flush waited on the running child"), 1_000),
        ),
      ]),
    ).toEqual([]);
    child.kill("SIGTERM");
    await child.wait();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await runner.flush()).toEqual([join("/recordings", "emulator@36.5.11.0.json")]);
  });
});
