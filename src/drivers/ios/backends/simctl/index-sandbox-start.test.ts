import { describe, expect, it } from "vitest";

import { SandboxRejectedError } from "../../../../driver-api/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import {
  done,
  jailFiles,
  plantJailFiles,
  platformCalls,
  sandboxedConfig,
  startSandboxed,
} from "../../test-jail.js";

describe("a sandboxed worker's iOS driver start (ADR 0103 section 4)", () => {
  const notAppleSilicon = "the iOS sandbox runs on Apple silicon only";
  const noFiles = "the iOS sandbox's files are not built (dist/jail/); build on a Mac with Xcode";
  const defaultSet =
    "drivers.ios.deviceSet: default lets DeviceHub or Simulator.app boot a simulator without the sandbox; use the simlock set";

  it.each([
    ["Apple silicon, checked majors", {}, jailFiles, {}, undefined, undefined],
    [
      "hw.optional.arm64 prints 0",
      { arm: done("0\n") },
      jailFiles,
      {},
      "not-apple-silicon",
      notAppleSilicon,
    ],
    [
      "sysctl exits non-zero",
      { arm: done("", 1, "unknown oid") },
      jailFiles,
      {},
      "not-apple-silicon",
      notAppleSilicon,
    ],
    [
      "macOS 28.0",
      { macos: done("28.0\n") },
      jailFiles,
      {},
      "unchecked-macos",
      "the iOS sandbox was checked on macOS 26, 27 only, and this worker runs macOS 28",
    ],
    [
      "sw_vers fails",
      { macos: done("", 1) },
      jailFiles,
      {},
      "unchecked-macos",
      "the iOS sandbox could not read this worker's macOS version",
    ],
    [
      "Xcode 28",
      { xcode: done("Xcode 28.0\nBuild version 28A1\n") },
      jailFiles,
      {},
      "unchecked-xcode",
      "the iOS sandbox was checked on Xcode 27 only, and this worker runs Xcode 28",
    ],
    [
      "xcodebuild -version fails",
      { xcode: done("", 1) },
      jailFiles,
      {},
      "unchecked-xcode",
      "the iOS sandbox could not read this worker's Xcode version",
    ],
    [
      "no dist/jail/simlock-jail",
      {},
      jailFiles.filter((file) => file !== "simlock-jail"),
      {},
      "missing-files",
      noFiles,
    ],
    [
      "no dist/jail/profile.sb",
      {},
      ["simlock-jail", "libsimlock-jail.dylib"],
      {},
      "missing-files",
      noFiles,
    ],
    [
      "deviceSet default, headless true",
      "none",
      jailFiles,
      { deviceSet: "default" },
      "device-set",
      defaultSet,
    ],
    [
      "deviceSet default, headless false",
      "none",
      jailFiles,
      { deviceSet: "default", headless: false },
      "device-set",
      defaultSet,
    ],
  ] as const)(
    "%s: the driver starts or is refused with its reason and summary",
    async (_case, calls, files, settings, reason, summary) => {
      const filesystem = new MemoryFilesystem();
      await plantJailFiles(filesystem, files);
      const runner = new ScriptedProcessRunner(calls === "none" ? [] : platformCalls(calls));
      const headless = "headless" in settings ? settings.headless : true;

      const started = startSandboxed(
        runner,
        {
          config: { ...sandboxedConfig, simulator: { audio: true, createTimeoutMs: 1, headless } },
          driverConfig: "deviceSet" in settings ? { deviceSet: settings.deviceSet } : {},
        },
        filesystem,
      );

      if (reason === undefined) {
        await expect(started).resolves.toBeDefined();
        return;
      }
      const error = await started.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SandboxRejectedError);
      expect(error).toMatchObject({ message: summary, platform: "ios", reason });
    },
  );
});
