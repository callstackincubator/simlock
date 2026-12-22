import { execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import type { AgentDeviceResult } from "./agent-device.js";
import type { SharedTestEnv } from "./env.js";
import { REPO_ROOT } from "./repo-root.js";
import { DEVICE_READY_MS, waitFor } from "./wait.js";

export function succeeds(file: string, args: readonly string[]): boolean {
  try {
    execFileSync(file, args, { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

interface RuntimeProbe {
  readonly platform: string;
  readonly arch: string;
  /** why: the text of `xcrun simctl list runtimes`; it throws when the command fails or gives no answer in <timeoutMs>. */
  list(timeoutMs: number): string;
  now(): number;
  pause(ms: number): void;
}

const HOST: RuntimeProbe = {
  arch: process.arch,
  list: (timeoutMs) =>
    execFileSync("xcrun", ["simctl", "list", "runtimes"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    }),
  now: () => Date.now(),
  // why: a file's platforms are decided while it is collected, so the wait cannot be a promise.
  pause: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  platform: process.platform,
};

const RUNTIME_LIST_RETRY_MS = 5_000;
// why: a simctl that hangs would hold the file's collection for ever; a list takes 0.2 s, and the first one after CoreSimulator starts a few seconds.
const RUNTIME_LIST_TIMEOUT_MS = 15_000;

/**
 * why: a file skips its iOS cases on a host with no iOS: not an Apple-silicon Mac, a Mac with no
 * simctl, or one whose simctl lists no iOS runtime. A simctl that is there and fails says nothing
 * about the host, so it is asked again for a few seconds and then fails the file with its error:
 * a skipped platform reads as a pass.
 */
export function hasIosRuntime(probe: RuntimeProbe = HOST): boolean {
  if (probe.platform !== "darwin" || probe.arch !== "arm64") return false;
  const deadline = probe.now() + RUNTIME_LIST_RETRY_MS;
  for (;;) {
    try {
      return probe.list(RUNTIME_LIST_TIMEOUT_MS).includes("iOS");
    } catch (error: unknown) {
      const failure = listFailure(error);
      if (failure.noSimctl) return false;
      if (probe.now() >= deadline) {
        throw new Error(
          `xcrun simctl list runtimes kept failing for ${String(RUNTIME_LIST_RETRY_MS / 1000)} s on a Mac that has simctl, so its iOS cases cannot be skipped: ${failure.text}`,
          { cause: error },
        );
      }
      probe.pause(500);
    }
  }
}

function listFailure(error: unknown): { readonly text: string; readonly noSimctl: boolean } {
  const failed = error as { code?: string; stderr?: string; message: string };
  if (failed.code === "ETIMEDOUT") {
    return { noSimctl: false, text: `no answer in ${String(RUNTIME_LIST_TIMEOUT_MS / 1000)} s` };
  }
  const text = (failed.stderr ?? "").trim() || failed.message;
  return {
    noSimctl: failed.code === "ENOENT" || /unable to find utility "simctl"/.test(text),
    text,
  };
}

export interface Target {
  readonly platform: "ios" | "android";
  readonly bundleId: string;
  readonly app: string;
  readonly deviceFlag: "--udid" | "--serial";
  readonly forbiddenFlags: (deviceId: string, dir: string) => string[][];
}

export const IOS: Target = {
  platform: "ios",
  bundleId: "com.callstack.appduct.playgroundnative",
  app: join(REPO_ROOT, "e2e/fixtures/appduct/ios/AppductPlayground.app"),
  deviceFlag: "--udid",
  forbiddenFlags: (_id, dir) => [["--ios-simulator-device-set", dir]],
};

export const ANDROID: Target = {
  platform: "android",
  bundleId: "com.callstack.appduct.playground",
  app: join(REPO_ROOT, "e2e/fixtures/appduct/android/AppductPlayground.apk"),
  deviceFlag: "--serial",
  forbiddenFlags: (id, dir) => [
    ["--ios-simulator-device-set", dir],
    ["--android-device-allowlist", id],
  ],
};

interface DeviceRow {
  readonly id: string;
  readonly driverDeviceId: string;
  // why: the address agent-device names the device by (an iOS UDID, an Android adb serial); on Android it is not the driver's device id.
  readonly address: string;
  readonly state: string;
}
interface LeaseRow {
  readonly id: string;
  readonly deviceId: string;
  readonly ownerId: string;
  readonly requesterId: string;
}
export interface RequestRow {
  readonly requesterId: string;
}

// why: the first snapshot on a fresh simulator starts the XCTest runner, which can take over agent-device's default 90 s request limit under load (DAEMON_REQUEST_TIMEOUT_MS); only --timeout raises that limit, so it is 150 s here and the 180 s process timeout stays above it.
export const FIRST_SNAPSHOT = { timeout: 180_000, flags: ["--timeout", "150000"] } as const;

async function listRows<T>(env: SharedTestEnv, flag: string): Promise<T[]> {
  const result = await env.cli(["list", flag], { timeout: 60_000 });
  expect(result.code, `simlock list ${flag}: ${result.stderr}`).toBe(0);
  return result.json as T[];
}

export const listDevices = (env: SharedTestEnv) => listRows<DeviceRow>(env, "--devices");
export const listLeases = (env: SharedTestEnv) => listRows<LeaseRow>(env, "--leases");

// why: `simlock list --requests` prints one text line per request (`Request <id>: <requester>[ on <worker>], ...`) or "No requests are waiting.", never JSON.
export async function listRequests(env: SharedTestEnv): Promise<RequestRow[]> {
  const result = await env.cli(["list", "--requests"], { timeout: 60_000 });
  expect(result.code, `simlock list --requests: ${result.stderr}`).toBe(0);
  return result.stdout
    .split("\n")
    .map((line) => /^Request \S+: ([^\s,]+)/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ requesterId: match[1] as string }));
}

export async function waitForFree(env: SharedTestEnv): Promise<void> {
  let observed = "nothing read yet";
  await waitFor(
    async () => {
      const [devices, leases, requests] = await Promise.all([
        listDevices(env),
        listLeases(env),
        listRequests(env),
      ]);
      // why: a released device is deleted and its record stays listed as `deleted`; the pool's new device is the one that has to be ready.
      const live = devices.filter((device) => device.state !== "deleted");
      observed = `devices ${live.map((device) => device.state).join(",") || "none"}; leases ${String(leases.length)}; requests ${String(requests.length)}`;
      return (
        live.length > 0 &&
        live.every((device) => device.state === "ready") &&
        leases.length === 0 &&
        requests.length === 0
      );
    },
    {
      timeout: DEVICE_READY_MS,
      interval: 1_000,
      label: () => `every device ready, no lease, no request; last observed: ${observed}`,
    },
  );
}

export function ok(result: AgentDeviceResult): void {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
}

export function failureText(result: AgentDeviceResult): string {
  return result.error?.message ?? `${result.stdout}\n${result.stderr}`;
}

// why: the device limit lives in the config of the daemon that owns devices (a worker, or a single host), so the caller passes that daemon; the caller waits for whatever it needs after the restart.
export async function setLimits(
  daemon: SharedTestEnv,
  target: Target,
  devices: number,
): Promise<void> {
  const config = JSON.parse(await readFile(daemon.configPath, "utf8")) as {
    capacity: { config: { limits: Record<string, unknown> } };
  };
  config.capacity.config.limits[target.platform] = { maxDevices: devices, maxRunning: devices };
  await writeFile(daemon.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await daemon.restart();
}

/**
 * why: ADR 0119: on Android a quick seed is settled soon after its first lease, and with `maxRunning: 1` that settle would hold the only slot between two cases. A warm-up lease names no device, so it gets the catalog's default phone; settling that kind's seed first leaves no quick seed to settle once the pool learns it. iOS settles when the worker is quiet and is not touched.
 */
export async function settleSeedOfWarmUp(daemon: SharedTestEnv, target: Target): Promise<void> {
  if (target.platform !== "android") return;
  const catalog = await daemon.cli(["catalog", "--json", "--platform", "android"]);
  expect(catalog.code, catalog.stderr).toBe(0);
  const phone = (
    catalog.json as { platforms: { platform: string; classDefaults: Record<string, string> }[] }
  ).platforms.find((entry) => entry.platform === "android")?.classDefaults["phone"];
  expect(phone, "the catalog names a default Android phone").toBeDefined();
  const seeded = await daemon.cli(["seed", "android", phone ?? "", "--json"], {
    timeout: SEED_SETTLE_MS,
  });
  expect(seeded.code, seeded.stderr).toBe(0);
}

/** why: a make and a settle take about 5 minutes on a loaded Mac; `simlock seed` itself waits up to 60. */
export const SEED_SETTLE_MS = 20 * 60_000;

export async function warmUp(daemon: SharedTestEnv, target: Target, count: number): Promise<void> {
  const ids: string[] = [];
  // why: a failed warm-up lease must not leave the earlier ones held, or their emulators outlive the test.
  try {
    for (let index = 1; index <= count; index += 1) {
      const lease = await daemon.cli(
        ["lease", "--detach", "--platform", target.platform, "--agent-id", `warmup-${index}`],
        { timeout: 330_000 },
      );
      expect(lease.code, lease.stderr).toBe(0);
      ids.push((lease.json as { lease: { id: string } }).lease.id);
    }
  } finally {
    for (const id of ids) {
      const released = await daemon.cli(["release", id], { timeout: 60_000 });
      expect(released.code, released.stderr).toBe(0);
    }
  }
  let observed = "nothing read yet";
  await waitFor(
    async () => {
      // why: the warm-up leases' devices are deleted at their release; the pool learned the kind and makes `count` new ones.
      const devices = (await listDevices(daemon)).filter((device) => device.state !== "deleted");
      observed = devices.map((device) => device.state).join(",") || "none";
      return devices.length >= count && devices.every((device) => device.state === "ready");
    },
    {
      timeout: DEVICE_READY_MS,
      interval: 1_000,
      label: () => `${String(count)} warm-up devices ready; last observed: ${observed}`,
    },
  );
}

// why: vitest holds a test's console output until the test ends; a write to fd 2 reaches the log at once, so a stuck test shows while it runs.
export function progress(line: string): void {
  writeSync(2, `${new Date().toISOString()} ${line}\n`);
}
