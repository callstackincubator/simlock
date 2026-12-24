import { iosDriverOver, type IosTestDriver } from "./test-driver.js";
import { resolve, join } from "node:path";

import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem, type Filesystem } from "../../ports/filesystem/index.js";
import { type ProcessResult, type ProcessRunner } from "../../ports/process/index.js";
import { type ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { FakeProcessTable } from "../../ports/supervision/index.js";
import { type IosDriverOptions } from "./index.js";
import { memorySourceDatabase } from "./test-sources.js";
import { deviceRoot, driverData, instanceId, plantManagedDevice, simctl } from "./test-slim.js";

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
  for (const file of files) await filesystem.writeFileAtomic(join(jailDirectory, file), "x");
}

export const jail = {
  baseEnvironment: { PATH: "/usr/bin" },
  directory: jailDirectory,
  home: "/Users/worker",
  leaseFilesRoot: "/data/lease-files",
};

export const sandboxedConfig = { sandbox: { enabled: true, reversePorts: [8081, 3000] } };

/** why: starts the driver the way the daemon does, with the sandbox on unless a test says otherwise. */
export async function startSandboxed(
  runner: ProcessRunner,
  extra: Partial<IosDriverOptions> = {},
  filesystem: Filesystem = new MemoryFilesystem(),
): Promise<IosTestDriver> {
  return await iosDriverOver({
    clock: new FakeClock(),
    config: sandboxedConfig,
    database: await memorySourceDatabase(),
    driverConfig: { deviceRoot },
    filesystem,
    idGenerator: { generate: () => "device-1" },
    instanceId,
    jail,
    processRunner: runner,
    simlockHome,
    ...extra,
  });
}

export const udid = driverData.udid;
export const jailFolder = join(simlockHome, "jail", udid);
export const deviceFolder = join(deviceRoot, udid);
const runtimeRoot = "/Runtimes/iOS-26-5/RuntimeRoot";
export const launchdProgram = join(runtimeRoot, "sbin", "launchd_sim");
export const xcodeContents = "/Applications/Xcode.app/Contents";
export const baseProfile = "BASE-PROFILE\n";

/** why: the compiled-profile values `simlock-jail compile` is given for the simulator `udid`, in the order `profile.sb` lists them. */
export function compileValues(token = "device"): string[] {
  return [
    `UDID=${udid}`,
    `TOKEN=${token}`,
    `DEVICE=${deviceFolder}`,
    `RUNTIME=${runtimeRoot}`,
    `LIBRARY=${join(jailDirectory, "libsimlock-jail.dylib")}`,
    `HOME=${jail.home}`,
    `XCODE=${xcodeContents}`,
    `JAIL=${jailFolder}`,
    `LEASE_FILES=${jail.leaseFilesRoot}`,
    `STAGING=${join(jailFolder, "staging")}`,
  ];
}

/** why: a worker's files as a sandboxed boot reads them: the build's jail files, the simulator's folder, its runtime and Xcode. */
export async function plantBootFiles(filesystem: MemoryFilesystem): Promise<void> {
  await plantJailFiles(filesystem);
  await filesystem.writeFileAtomic(join(jailDirectory, "profile.sb"), baseProfile);
  await plantManagedDevice(filesystem);
  await filesystem.mkdirp(join(runtimeRoot, "sbin"));
  await filesystem.writeFileAtomic(launchdProgram, "x");
  await filesystem.mkdirp(jail.home);
  await filesystem.mkdirp(xcodeContents);
}

export function catalogListed() {
  const stdout = JSON.stringify({
    devicetypes: [{ identifier: driverData.deviceTypeId, name: "iPhone 16" }],
    runtimes: [
      {
        identifier: driverData.runtimeId,
        isAvailable: true,
        name: "iOS 26.5",
        runtimeRoot,
        supportedDeviceTypes: [],
        version: "26.5",
      },
    ],
  });
  return {
    match: { command: "xcrun", args: simctl("list", "-j", "devicetypes", "runtimes").args },
    result: done(stdout),
  };
}

/** why: the root `launchd_sim` of the simulator, a process of its own and one of another's, as `ps` shows them. */
export function plantProcesses(table: FakeProcessTable): void {
  table.set([
    {
      command: `${launchdProgram} ${join(deviceFolder, "data/var/run/launchd_bootstrap.plist")}`,
      cpuSeconds: 0,
      pid: 500,
      ppid: 1,
    },
    { command: "/System/backboardd", cpuSeconds: 0, pid: 501, ppid: 500 },
    { command: "/bin/other", cpuSeconds: 0, pid: 900, ppid: 1 },
  ]);
}

export function lsofCalls(...pids: readonly number[]) {
  return {
    match: { command: "lsof", args: ["-a", "-d", "txt", "-Fpn", "-p", pids.join(",")] },
    result: done(pids.map((pid) => `p${String(pid)}\nftxt\nn${launchdProgram}\n`).join("")),
  };
}

export function checkCall(code = 0, stderr = "", ...pids: readonly number[]) {
  return {
    match: {
      command: join(jailDirectory, "simlock-jail"),
      args: ["check", ...(pids.length === 0 ? ["500", "501"] : pids.map(String))],
    },
    result: done("", code, stderr),
  };
}

/** why: the calls of one sandboxed prepare boot up to where a case ends: the compile, the boot, then the root lookup and the check. */
export function bootScript(
  stages: {
    readonly compile?: ProcessResult;
    readonly renames?: boolean;
    readonly lsof?: ProcessResult | "none";
    readonly check?: { readonly code?: number; readonly stderr?: string; readonly hangs?: true };
  } = {},
) {
  const { compile = done(), lsof, check = {}, renames = true } = stages;
  const calls: ScriptedProcessExpectation[] = [
    ...platformCalls(),
    ...(renames ? [{ match: simctl("rename", udid, driverData.name) }] : []),
    catalogListed(),
    {
      match: { command: "xcode-select", args: ["-p"] },
      result: done(`${xcodeContents}/Developer\n`),
    },
    {
      match: {
        command: join(jailDirectory, "simlock-jail"),
        args: [
          "compile",
          join(jailFolder, "profile.sb"),
          join(jailFolder, "profile"),
          ...compileValues(),
        ],
      },
      result: compile,
    },
  ];
  if (compile.code !== 0) return calls;
  calls.push(
    { match: simctl("boot", udid) },
    { match: simctl("bootstatus", udid, "-b") },
    { match: simctl("listapps", udid) },
  );
  if (lsof === "none") return calls;
  calls.push(lsof === undefined ? lsofCalls(500) : { ...lsofCalls(500), result: lsof });
  calls.push({
    ...checkCall(check.code ?? 0, check.stderr ?? ""),
    ...(check.hangs === true ? { hangs: true } : {}),
  });
  return calls;
}
