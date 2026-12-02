import { resolve } from "node:path";

import type { ProcessResult } from "../../ports/index.js";
import { MemoryFilesystem, ScriptedProcessRunner, type Filesystem } from "../../ports/index.js";
import { FakeClock } from "../../ports/index.js";
import { IosSimctlDriver, type IosSimctlDriverOptions } from "./index.js";
import { memorySourceDatabase } from "./testing.js";
import { deviceRoot, instanceId } from "./test-slim.js";

// why: the fixtures of the sandboxed driver's tests (ADR 0103), shared by the files that start and boot one.

export const jailDirectory = resolve("/pkg/dist/jail");
export const simlockHome = "/home/.simlock";
export const jailFiles = ["simlock-jail", "libsimlock-jail.dylib", "profile.sb"] as const;

export function done(stdout = "", code = 0, stderr = ""): ProcessResult {
  return { code, stderr, stdout };
}

/** why: the three calls a sandboxed driver's start makes, in order, on a Mac the sandbox was checked on. */
export function platformCalls(
  overrides: Partial<Record<"arm" | "macos" | "xcode", ProcessResult>> = {},
) {
  return [
    {
      match: { command: "sysctl", args: ["-n", "hw.optional.arm64"] },
      result: overrides.arm ?? done("1\n"),
    },
    {
      match: { command: "sw_vers", args: ["-productVersion"] },
      result: overrides.macos ?? done("26.1\n"),
    },
    {
      match: { command: "xcodebuild", args: ["-version"] },
      result: overrides.xcode ?? done("Xcode 27.0\nBuild version 27A1\n"),
    },
  ];
}

export async function plantJailFiles(
  filesystem: MemoryFilesystem,
  files: readonly string[] = jailFiles,
): Promise<void> {
  await filesystem.mkdirp(jailDirectory);
  for (const file of files) await filesystem.writeFileAtomic(`${jailDirectory}/${file}`, "x");
}

export const sandboxedConfig = { sandbox: { enabled: true, reversePorts: [8081, 3000] } };

/** why: starts the driver the way the daemon does, with the sandbox on unless a test says otherwise. */
export async function startSandboxed(
  runner: ScriptedProcessRunner,
  extra: Partial<IosSimctlDriverOptions> = {},
  filesystem: Filesystem = new MemoryFilesystem(),
): Promise<IosSimctlDriver> {
  return await IosSimctlDriver.create({
    clock: new FakeClock(),
    config: sandboxedConfig,
    database: await memorySourceDatabase(),
    driverConfig: { deviceRoot },
    filesystem,
    idGenerator: { generate: () => "device-1" },
    instanceId,
    jail: { baseEnvironment: { PATH: "/usr/bin" }, directory: jailDirectory },
    processRunner: runner,
    simlockHome,
    ...extra,
  });
}
