import { describe, expect, it } from "vitest";

import type { FakeDriverPlatformScript, ScriptedPhysicalDevice } from "./fake-driver/types.js";
import { waitFor, withDaemon, type TestEnv } from "./helpers/index.js";

const UDID_A = "00008110-001A2B3C4D5E";
const UDID_B = "00008110-00B0B0B0B0B0";
const UDID_IPAD = "00008112-00C1C1C1C1C1";
const SERIAL = "R58M123ABC";

const IPHONE_A: ScriptedPhysicalDevice = {
  apps: ["com.example.app0", "com.example.app1"],
  class: "phone",
  ids: [UDID_A],
  model: "iPhone 15 Pro",
  osVersion: "18.4",
};
const IPHONE_B: ScriptedPhysicalDevice = { ...IPHONE_A, ids: [UDID_B] };
const IPAD: ScriptedPhysicalDevice = {
  apps: ["com.example.notes"],
  class: "tablet",
  ids: [UDID_IPAD],
  model: "iPad Pro 13-inch",
  osVersion: "18.4",
};
const PIXEL: ScriptedPhysicalDevice = {
  apps: ["com.example.mail"],
  class: "phone",
  ids: [SERIAL],
  model: "Pixel 9",
  osVersion: "34",
};

const IOS_BASE = {
  availableOsVersions: ["18.4"],
  defaultModels: { phone: ["iPhone 16"] },
  knownModels: ["iPhone 16", "iPhone 15 Pro"],
  modelClasses: { "iPhone 15 Pro": "phone", "iPhone 16": "phone" },
} as const;

const ANDROID_BASE = {
  availableOsVersions: ["34"],
  defaultModels: { phone: ["Pixel 9"] },
  knownModels: ["Pixel 9"],
  modelClasses: { "Pixel 9": "phone" },
} as const;

interface Grant {
  readonly lease: { readonly id: string };
  readonly environment: Record<string, string>;
  readonly device: {
    readonly id: string;
    readonly driverDeviceId: string;
    readonly physical?: boolean;
    readonly class?: string;
    readonly mode?: string;
    readonly spec: { readonly model: string; readonly osVersion: string };
  };
}

interface PhysicalDevices {
  readonly ios?: readonly ScriptedPhysicalDevice[];
  readonly android?: readonly ScriptedPhysicalDevice[];
}

function daemonOptions(
  devices: PhysicalDevices,
  options: { readonly config?: Record<string, unknown>; readonly ios?: FakeDriverPlatformScript },
  http?: number,
) {
  return {
    configOverrides: {
      ...options.config,
      ...(http === undefined ? {} : { http: { enabled: true, host: "127.0.0.1", port: http } }),
    },
    driverScript: {
      android: { ...ANDROID_BASE, physicalDevices: devices.android ?? [] },
      ios: { ...IOS_BASE, ...options.ios, physicalDevices: devices.ios ?? [] },
    },
  };
}

async function enrollDevices(env: TestEnv, devices: PhysicalDevices): Promise<void> {
  for (const [platform, list] of [
    ["ios", devices.ios ?? []],
    ["android", devices.android ?? []],
  ] as const) {
    for (const device of list) {
      const added = await env.cli(["device", "add", "--platform", platform, device.ids[0] ?? ""]);
      expect(added.code, added.stderr).toBe(0);
    }
  }
}

async function startWith(
  devices: PhysicalDevices,
  options: {
    readonly config?: Record<string, unknown>;
    readonly ios?: FakeDriverPlatformScript;
  } = {},
): Promise<TestEnv> {
  const env = await withDaemon(daemonOptions(devices, options));
  await enrollDevices(env, devices);
  return env;
}

function physical(agent: string, ...extra: readonly string[]): string[] {
  return ["lease", "--platform", "ios", "--physical", "--agent-id", agent, ...extra];
}

async function granted(env: TestEnv, args: readonly string[]): Promise<Grant> {
  const result = await env.cli([...args, "--detach"], { timeout: 30_000 });
  expect(result.code, result.stderr).toBe(0);
  return result.json as Grant;
}

async function release(env: TestEnv, grant: Grant): Promise<void> {
  const result = await env.cli(["release", grant.lease.id]);
  expect(result.code, result.stderr).toBe(0);
}

async function named(env: TestEnv, ...names: string[]) {
  return (await env.events()).filter((entry) => names.includes(entry.event));
}

function isQueuedAt(event: unknown, position: number): boolean {
  const record = event as Record<string, unknown>;
  return (
    record.push === "progress" && record.stage === "queued" && record.queuePosition === position
  );
}

async function queuedAt(
  handle: ReturnType<TestEnv["cliBackground"]>,
  position: number,
): Promise<void> {
  await waitFor(() => handle.progressEvents().some((event) => isQueuedAt(event, position)), {
    label: `a request queued at position ${String(position)}`,
  });
}

async function setPhysical(
  env: TestEnv,
  platform: "ios" | "android",
  devices: readonly ScriptedPhysicalDevice[],
): Promise<void> {
  await env.driverScript.merge({ [platform]: { physicalDevices: devices } });
}

describe("a physical lease request: grant", () => {
  it("lease --platform ios --physical is granted a free, present, enrolled iPhone; the grant shows it physical; lease.granted has source warm; the fake driver log has no provision or boot", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    await env.driverLog.clear();

    const grant = await granted(env, physical("agent-a"));

    expect(grant.device.driverDeviceId).toBe(UDID_A);
    expect(grant.device.physical).toBe(true);
    const events = await named(env, "lease.granted");
    expect(events.map((entry) => (entry.payload as { source: string }).source)).toEqual(["warm"]);
    const calls = (await env.driverLog.calls()).map((call) => call.operation);
    expect(calls).not.toContain("provision");
    expect(calls).not.toContain("makeReady");
  });

  it("lease --platform ios without --physical, with only a free enrolled iPhone, gets a simulator", async () => {
    const env = await startWith({ ios: [IPHONE_A] });

    const grant = await granted(env, ["lease", "--platform", "ios", "--agent-id", "agent-sim"]);

    expect(grant.device.physical).toBe(false);
    expect(grant.device.driverDeviceId).toMatch(/^fake-ios-/);
    expect(grant.device.driverDeviceId).not.toBe(UDID_A);
  });

  it('--device "iphone 15 pro" --os ">=18 <19" is granted the enrolled iPhone 15 Pro on 18.4', async () => {
    const env = await startWith({ ios: [IPAD, IPHONE_A] });

    const grant = await granted(
      env,
      physical("agent-model", "--device", "iphone 15 pro", "--os", ">=18 <19"),
    );

    expect(grant.device.driverDeviceId).toBe(UDID_A);
    expect(grant.device.spec).toMatchObject({ model: "iPhone 15 Pro", osVersion: "18.4" });
  });

  it("--platform android --physical --os 34 is granted the phone on API 34", async () => {
    const env = await startWith({ android: [PIXEL] });

    const grant = await granted(env, [
      "lease",
      "--platform",
      "android",
      "--physical",
      "--os",
      "34",
      "--agent-id",
      "agent-android",
    ]);

    expect(grant.device.driverDeviceId).toBe(SERIAL);
    expect(grant.device.physical).toBe(true);
    expect(grant.device.spec.osVersion).toBe("34");
  });

  it("the grant's environment is the fake driver's answer for that device: SIMLOCK_DEVICE_UDID on iOS, ANDROID_SERIAL and ANDROID_ADB_SERVER_PORT=5037 on Android", async () => {
    const env = await startWith({ android: [PIXEL], ios: [IPHONE_A] });

    const ios = await granted(env, physical("agent-ios"));
    const android = await granted(env, [
      "lease",
      "--platform",
      "android",
      "--physical",
      "--agent-id",
      "agent-android",
    ]);

    expect(ios.environment).toEqual({ SIMLOCK_DEVICE_UDID: UDID_A });
    expect(android.environment).toEqual({
      ANDROID_ADB_SERVER_PORT: "5037",
      ANDROID_SERIAL: SERIAL,
    });
  });
});

describe("a physical lease request nothing could match", () => {
  it("exits with UNKNOWN_MODEL at once, records lease.rejected unresolvable-spec, and never queues: with no iPhone enrolled", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    const accepted = await granted(env, physical("agent-first"));
    await release(env, accepted);
    expect((await env.cli(["device", "remove", UDID_A])).code).toBe(0);

    const refused = await env.cli(physical("agent-none", "--detach"), { timeout: 15_000 });

    expect(refused.code, refused.stderr).toBe(12);
    expect(refused.error?.code).toBe("UNKNOWN_MODEL");
    const rejected = await named(env, "lease.rejected");
    expect(rejected.map((entry) => (entry.payload as { reason: string }).reason)).toEqual([
      "unresolvable-spec",
    ]);
    expect(await named(env, "lease.queued")).toEqual([]);
  });

  it("exits with UNKNOWN_MODEL at once, records lease.rejected unresolvable-spec, and never queues: with --class tablet and only iPhones enrolled", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    const accepted = await granted(env, physical("agent-phone"));
    await release(env, accepted);

    const refused = await env.cli(physical("agent-tablet", "--class", "tablet", "--detach"), {
      timeout: 15_000,
    });

    expect(refused.code, refused.stderr).toBe(12);
    expect(refused.error?.code).toBe("UNKNOWN_MODEL");
    const rejected = await named(env, "lease.rejected");
    expect(rejected.map((entry) => (entry.payload as { reason: string }).reason)).toEqual([
      "unresolvable-spec",
    ]);
    expect(await named(env, "lease.queued")).toEqual([]);
  });
});

describe("a physical lease request that waits", () => {
  it("two agents asking for the same single device: one is granted, the other is queued and granted after the first releases and the reclaim ends", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    const first = await granted(env, physical("agent-a"));
    expect(first.device.driverDeviceId).toBe(UDID_A);

    const waiter = env.cliBackground(physical("agent-b"));
    await queuedAt(waiter, 1);
    await release(env, first);

    const second = JSON.parse(await waiter.firstStdoutLine(30_000)) as Grant;
    expect(second.device.driverDeviceId).toBe(UDID_A);
    expect(second.device.physical).toBe(true);
    await env.expectEvents([
      "lease.granted",
      "lease.released",
      "device.reclaimed",
      "lease.granted",
    ]);
  });

  it("--no-wait with every match leased is NO_CAPACITY", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    const first = await granted(env, physical("agent-a", "--no-wait"));
    expect(first.device.driverDeviceId).toBe(UDID_A);

    const refused = await env.cli(physical("agent-b", "--no-wait", "--detach"), {
      timeout: 15_000,
    });

    expect(refused.code, refused.stderr).toBe(11);
    expect(refused.error?.code).toBe("NO_CAPACITY");
  });

  it("a queued physical request is granted a matching device enrolled while it waits", async () => {
    const env = await startWith({ ios: [IPHONE_A] });
    await granted(env, physical("agent-a"));
    const waiter = env.cliBackground(physical("agent-b"));
    await queuedAt(waiter, 1);
    await setPhysical(env, "ios", [IPHONE_A, IPHONE_B]);

    const added = await env.cli(["device", "add", "--platform", "ios", UDID_B]);

    expect(added.code, added.stderr).toBe(0);
    const second = JSON.parse(await waiter.firstStdoutLine(30_000)) as Grant;
    expect(second.device.driverDeviceId).toBe(UDID_B);
  });
});
