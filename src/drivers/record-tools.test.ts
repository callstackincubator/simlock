import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { NodeFilesystem, NodeProcessRunner } from "../ports/index.js";
import {
  avdConfigWritten,
  RecordingProcessRunner,
  toolName,
  type ToolRecording,
} from "./recording-process-runner.js";

const AVD = "simlock";
const SECOND_AVD = "simlock_second";
// why: an image this machine has, named as the driver names one; change it to one the recording machine has.
const SYSTEM_IMAGE =
  process.env.SIMLOCK_RECORD_SYSTEM_IMAGE ?? "system-images;android-35;default;arm64-v8a";
const NO_SUCH_UDID = "00000000-0000-0000-0000-00000000DEAD";
const TIMEOUT_MS = 120_000;

// why: what the Android driver's library profile leaves of an AVD's config.ini: its `hw.` lines without `hw.device.hash2`.
function dropDeviceHash(path: string): void {
  const kept = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !line.startsWith("hw.device.hash2"));
  writeFileSync(path, kept.join("\n"));
}

// why: what each tool prints with no device made, booted or attached, so any machine with the tools can record it.
function devicelessCalls(
  root: string,
  sdk: string | undefined,
): readonly (readonly [string, readonly string[]])[] {
  // why: SIMLOCK_RECORD_EMULATOR names one more emulator build to record beside the SDK's own, in a run of its own: a run holds one version of a tool.
  const emulator = process.env.SIMLOCK_RECORD_EMULATOR;
  if (emulator !== undefined) {
    return [
      [emulator, ["-version"]],
      [emulator, ["-help"]],
    ];
  }
  const ios: readonly (readonly [string, readonly string[]])[] = [
    ["xcodebuild", ["-version"]],
    ["xcrun", ["simctl", "list", "-j", "devicetypes", "runtimes"]],
    ["xcrun", ["simctl", "runtime", "list", "-j"]],
    ["xcrun", ["simctl", "--set", root, "list", "-j", "devices"]],
    ["xcrun", ["simctl", "--set", root, "boot", NO_SUCH_UDID]],
    ["xcrun", ["simctl", "--set", root, "shutdown", NO_SUCH_UDID]],
    ["xcrun", ["simctl", "--set", root, "delete", NO_SUCH_UDID]],
  ];
  if (sdk === undefined) return ios;
  const tools = join(sdk, "cmdline-tools", "latest", "bin");
  return [
    ...ios,
    [join(sdk, "platform-tools", "adb"), ["version"]],
    [join(sdk, "emulator", "emulator"), ["-version"]],
    [join(sdk, "emulator", "emulator"), ["-help"]],
    [join(tools, "sdkmanager"), ["--version"]],
    [join(tools, "avdmanager"), ["list", "device"]],
    // why: makes an AVD's files and boots nothing; the driver's own call, whose config.ini it later reads.
    [join(tools, "avdmanager"), ["create", "avd", "-n", AVD, "-k", SYSTEM_IMAGE, "-d", "pixel_6"]],
    // why: a second AVD beside the first, after the first lost the line a library profile drops: shows what `create` writes into another AVD's config.ini (#1048).
    [
      join(tools, "avdmanager"),
      ["create", "avd", "-n", SECOND_AVD, "-k", SYSTEM_IMAGE, "-d", "pixel_6"],
    ],
  ];
}

// why: a recording run needs the real tools; SIMLOCK_RECORD_TOOLS names the folder it writes, as for every recording run (`src/drivers/recordings` is the checked-in one).
describe.runIf(process.env.SIMLOCK_RECORD_TOOLS !== undefined)("recording the device tools", () => {
  it(
    "writes one file per tool and version with what each deviceless call printed",
    async () => {
      const directory = process.env.SIMLOCK_RECORD_TOOLS;
      if (directory === undefined)
        throw new Error("SIMLOCK_RECORD_TOOLS names the folder to write");
      const root = mkdtempSync(join(tmpdir(), "simlock-record-"));
      const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
      const runner = new RecordingProcessRunner({
        directory,
        filesystem: new NodeFilesystem(),
        inner: new NodeProcessRunner(),
        scrub: {
          [homedir()]: "<home>",
          [root]: "<root>",
          ...(sdk === undefined ? {} : { [sdk]: "<sdk>" }),
        },
        written: avdConfigWritten,
      });

      const calls = devicelessCalls(root, sdk);
      try {
        for (const [command, args] of calls) {
          if (args.includes(SECOND_AVD)) dropDeviceHash(join(root, `${AVD}.avd`, "config.ini"));
          await runner.run(command, args, {
            env: { ...process.env, ANDROID_AVD_HOME: root },
            timeoutMs: TIMEOUT_MS,
          });
        }
      } finally {
        rmSync(root, { force: true, recursive: true });
      }

      const written = await runner.flush();
      const recordings = written.map(
        (path) => JSON.parse(readFileSync(path, "utf8")) as ToolRecording,
      );
      const made = new Map<string, (readonly string[])[]>();
      for (const [command, args] of calls) {
        const scrubbed = args.map((argument) => argument.replaceAll(root, "<root>"));
        made.set(toolName(command), [...(made.get(toolName(command)) ?? []), scrubbed]);
      }
      expect(written.map((path) => basename(path)).sort()).toEqual(
        recordings.map(({ tool, version }) => `${tool}@${version}.json`).sort(),
      );
      expect(recordings.map(({ tool }) => tool).sort()).toEqual([...made.keys()].sort());
      expect(recordings.filter(({ version }) => version === "unversioned")).toEqual([]);
      for (const { calls: recorded, tool } of recordings) {
        expect(recorded.map(({ argv }) => argv)).toEqual(
          expect.arrayContaining(made.get(tool) ?? []),
        );
      }
      const printed = (tool: string, argv: readonly string[]) =>
        recordings
          .find((recording) => recording.tool === tool)
          ?.calls.find((call) => call.argv.join(" ") === argv.join(" "));
      expect(printed("xcodebuild", ["-version"])?.stdout).toMatch(/^Xcode \d/);
      if (sdk !== undefined && process.env.SIMLOCK_RECORD_EMULATOR === undefined) {
        const second = calls.find(([, args]) => args.includes(SECOND_AVD))?.[1] ?? [];
        // why: #1048: making a second AVD writes hw.device.hash2 back into the first one's config.ini.
        expect(
          printed("avdmanager", second)?.files?.[join("<root>", `${AVD}.avd`, "config.ini")],
        ).toMatch(/^hw\.device\.hash2=/m);
      }
    },
    10 * TIMEOUT_MS,
  );
});
