import { iosDriverOver, type IosTestDriver } from "./test-driver.js";
import { join, resolve } from "node:path";

import { expect, vi } from "vitest";

import { OWNED_ROOT_MARKER_FILE, type OwnedRootMarker } from "../device-root/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem, type Filesystem } from "../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import type { Logger } from "../../ports/logging/index.js";
import type { SimctlDriverConfig } from "./backends/simctl/definition.js";
import type { SimulatorSlimming, SlimmedFact, SlimSkippedFact } from "./index.js";
import { memorySourceDatabase } from "./test-sources.js";

export { exceptAllBut } from "../../simslim/testing.js";

// why: the slim boot's fixtures, shared by the driver's two test files (index.test.ts is at its size limit).

// why: the driver passes `resolve(root)` to simctl, which puts a drive letter on a Windows host.
export const deviceRoot = resolve("/Devices");

export const sourcesSetPath = join(deviceRoot, "sources");

// why: the driver joins these under `simlockHome` with `join`, so a Windows host spells them with backslashes.
export const simlockDeviceRoot = join("/home/.simlock", "devices", "ios");
export const unownedSourcesSet = join("/home/.simlock", "devices", "ios-sources");

/** why: the in-memory filesystem names a path in `/` form without a drive letter, so a test compares in that form. */
export function inPosixForm(path: string): string {
  return path.replace(/^[A-Za-z]:(?=[\\/])/, "").replaceAll("\\", "/");
}

export const instanceId = "instance-1";

export const driverData = {
  deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
  name: "simlock-device-1",
  runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
  udid: "00000000-0000-0000-0000-000000000001",
} as const;

export const dataPath = `${deviceRoot}/${driverData.udid}/data`;

export function simctlArgs(...args: readonly string[]): string[] {
  return ["simctl", "--set", deviceRoot, ...args];
}

export function simctl(...args: readonly string[]): {
  readonly command: string;
  readonly args: string[];
} {
  return { args: simctlArgs(...args), command: "xcrun" };
}

/**
 * why: Bounded on purpose. An unexpected invocation makes `ScriptedProcessRunner.spawn` throw
 * synchronously, `#invokeSimctl` turns that into a `DriverCrashError`, and the call this
 * is waiting for never arrives -- an unbounded spin then hangs the whole suite instead of
 * reporting which argv the driver actually produced.
 */
export async function waitForCalls(runner: ScriptedProcessRunner, count: number): Promise<void> {
  for (let tick = 0; tick < 1_000 && runner.calls.length < count; tick += 1) {
    await Promise.resolve();
  }

  expect(
    runner.calls.map((call) => call.args),
    `simctl never reached ${String(count)} calls`,
  ).toHaveLength(count);
}

/**
 * why: Plants a managed device in the root the way a real one arrives: inside a root Simlock
 * already owns and marked as such.
 *
 * A bare `mkdirp(dataPath)` describes a state that cannot occur -- `ensureOwnedRoot` creates
 * a root empty and marks it in the same publish, so a root holding a device always carries
 * the marker. Without it the fixture is a non-empty unmarked root, which the driver is
 * required to refuse (ADR 0001, decision 2), and every test built on it fails at `create`
 * for a reason that has nothing to do with what it set out to prove.
 */
export async function plantManagedDevice(filesystem: Filesystem): Promise<void> {
  const marker: OwnedRootMarker = {
    instanceId,
    owner: "simlock",
    platform: "ios",
    schemaVersion: 1,
  };
  await filesystem.mkdirp(deviceRoot);
  await filesystem.writeFileAtomic(
    `${deviceRoot}/${OWNED_ROOT_MARKER_FILE}`,
    JSON.stringify(marker),
  );
  await filesystem.mkdirp(dataPath);
}

export async function createSlimDriver(
  runner: ScriptedProcessRunner,
  filesystem: Filesystem,
  slim: SimctlDriverConfig["slim"] | undefined,
  onSlimmed?: (fact: SlimmedFact) => void,
  onSlimSkipped?: (fact: SlimSkippedFact) => void,
  slimByDefault = false,
  clock = new FakeClock(),
  logger?: Logger,
  slimming?: SimulatorSlimming,
): Promise<IosTestDriver> {
  return await iosDriverOver({
    database: await memorySourceDatabase(),
    driverConfig: { deviceRoot },
    instanceId,
    simlockHome: "/home/.simlock",
    clock,
    filesystem,
    idGenerator: { generate: () => "device-1" },
    ...(onSlimmed === undefined ? {} : { onSlimmed }),
    ...(onSlimSkipped === undefined ? {} : { onSlimSkipped }),
    ...(logger === undefined ? {} : { logger }),
    launchdOverridesRoot: overridesRoot,
    processRunner: runner,
    ...(slim === undefined ? {} : { config: { slim } }),
    ...(slimming === undefined ? {} : { slimming }),
    slimByDefault,
  });
}

export const overridesRoot = "/private/var/tmp";

export function overridesFolder(udid: string): string {
  return join(overridesRoot, `com.apple.CoreSimulator.SimDevice.${udid}`);
}

export function overridesPath(udid: string): string {
  return join(overridesFolder(udid), "disabled.plist");
}

export function overridesPlist(entries: Readonly<Record<string, boolean>>): string {
  const lines = Object.entries(entries).map(
    ([label, off]) => `<key>${label}</key><${String(off)}/>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${lines.join("")}</dict></plist>\n`;
}

/** why: Records what is written and fails a removal when a test asks, as an unwritable store would. */
export class FaultyFilesystem extends MemoryFilesystem {
  readonly writes: string[] = [];
  failing: "rm" | undefined;
  failureMessage = "disk full";

  override async writeFileAtomic(
    path: string,
    contents: string,
    options?: Parameters<MemoryFilesystem["writeFileAtomic"]>[2],
  ): Promise<void> {
    await super.writeFileAtomic(path, contents, options);
    this.writes.push(path);
  }

  override async rm(path: string): Promise<void> {
    if (this.failing === "rm") throw new Error(this.failureMessage);
    await super.rm(path);
  }
}

/** why: The simctl calls of one slim boot: simslim writes and checks through a runner of its own. */
export function slimBootCalls(udid: string) {
  return [
    { match: simctl("rename", udid, driverData.name) },
    { match: simctl("boot", udid) },
    { match: simctl("bootstatus", udid, "-b") },
    { match: simctl("listapps", udid) },
  ];
}

export const prepareSlim = { mode: "slim", purpose: "prepare" } as const;

// why: DeviceHub's preferences are edited as an export, a PlistBuddy edit of it and an import back
// through cfprefsd (`defaults`); the export sits in the launchd overrides root.
const deviceHubStaging = join(overridesRoot, "devicehub-preferences.plist");

export function deviceHubEdit(command: string) {
  return [
    { command: "defaults", args: ["export", "com.apple.dt.Devices", deviceHubStaging] },
    { command: "/usr/libexec/PlistBuddy", args: ["-c", command, deviceHubStaging] },
    { command: "defaults", args: ["import", "com.apple.dt.Devices", deviceHubStaging] },
  ];
}

// why: turning clipboard sync off is read back from a fresh export (#1822), so its calls end with an export and a Print that answers false.
export function deviceHubDisable(udid: string) {
  const path = `:DevicePreferences:${udid}:pasteboardSyncEnabled`;
  return [
    ...deviceHubEdit(`Set ${path} false`).map((match) => ({ match })),
    { match: { command: "defaults", args: ["export", "com.apple.dt.Devices", deviceHubStaging] } },
    {
      match: {
        command: "/usr/libexec/PlistBuddy",
        args: ["-c", `Print ${path}`, deviceHubStaging],
      },
      result: { code: 0, stderr: "", stdout: "false\n" },
    },
  ];
}

/** why: Lets queued continuations run, so a test can see that something has not happened yet. */
export async function flushMicrotasks221(): Promise<void> {
  for (let count = 0; count < 100; count += 1) await Promise.resolve();
}

/**
 * why: What a promise settled with, once it has: a promise still open fails a named assertion rather
 * than the test's own timeout, so a deadline that never ends anything reads as that.
 */
export async function settledValue(promise: Promise<unknown>): Promise<unknown> {
  const state: { done: boolean; value: unknown } = { done: false, value: undefined };
  const settle = (value: unknown): void => {
    state.done = true;
    state.value = value;
  };
  void promise.then(settle, settle);
  await vi.waitFor(() => expect(state.done).toBe(true));
  return state.value;
}
