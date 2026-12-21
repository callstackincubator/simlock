import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { waitFor, waitForDeviceState, withDaemon, type TestEnv } from "./helpers/index.js";

interface Grant {
  readonly lease: { readonly id: string; readonly ttlDeadline: number };
  readonly device: { readonly id: string; readonly driverDeviceId: string };
}

interface Leased {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly driverDeviceId: string;
  readonly ttlDeadline: number;
}

type Platform = "ios" | "android";

const MODELS = {
  ios: { model: "iPhone 16", os: "18.4" },
  android: { model: "Pixel 8", os: "34" },
} as const;

async function prepare(env: TestEnv, extra: Record<string, unknown> = {}): Promise<void> {
  await env.driverScript.set({
    ios: { availableOsVersions: ["18.4"], knownModels: ["iPhone 16"], ...extra },
    android: { availableOsVersions: ["34"], knownModels: ["Pixel 8"] },
  });
}

async function lease(env: TestEnv, platform: Platform, ttl?: string): Promise<Leased> {
  const { model, os } = MODELS[platform];
  const result = await env.cli([
    "lease",
    "--platform",
    platform,
    "--device",
    model,
    "--os",
    os,
    "--agent-id",
    `startup-${platform}`,
    "--detach",
    ...(ttl === undefined ? [] : ["--ttl", ttl]),
  ]);
  expect(result.code, result.stderr).toBe(0);
  const grant = result.json as Grant;
  return {
    deviceId: grant.device.id,
    driverDeviceId: grant.device.driverDeviceId,
    leaseId: grant.lease.id,
    ttlDeadline: grant.lease.ttlDeadline,
  };
}

async function script(
  env: TestEnv,
  platform: Platform,
  devices: readonly { deviceId: string; runState: "running" | "stopped" | "transitioning" }[],
): Promise<void> {
  await env.driverScript.merge({ [platform]: { managedReality: { devices } } });
}

async function stopDaemon(env: TestEnv): Promise<void> {
  expect((await env.cli(["daemon", "stop"])).code).toBe(0);
  await waitFor(() => !existsSync(env.socketPath), { label: "daemon socket removed" });
}

async function restart(env: TestEnv): Promise<void> {
  await stopDaemon(env);
  const started = await env.startDaemon();
  expect(started.code, started.stderr).toBe(0);
}

async function renewError(env: TestEnv, leaseId: string): Promise<string | undefined> {
  return (await env.cli(["lease", "renew", leaseId])).error?.code;
}

async function leaseEvents(env: TestEnv, leaseId: string) {
  return (await env.events()).filter(
    (entry) =>
      (entry.event === "lease.released" || entry.event === "lease.expired") &&
      (entry.payload as { leaseId?: string }).leaseId === leaseId,
  );
}

async function reclaimCalls(env: TestEnv, driverDeviceId: string) {
  return (await env.driverLog.calls()).filter(
    (call) =>
      call.operation === "reclaim" &&
      (call.arguments[0] as { deviceId?: string }).deviceId === driverDeviceId,
  );
}

async function destroyCalls(env: TestEnv, driverDeviceId: string) {
  return (await env.driverLog.calls()).filter(
    (call) =>
      call.operation === "destroy" &&
      (call.arguments[0] as { deviceId?: string }).deviceId === driverDeviceId,
  );
}

describe("startup ends every lease whose device is not running", () => {
  it("a daemon restarted after its leased device was scripted stopped answers a renew of that lease with UNKNOWN_LEASE, records lease.released with reason device-lost, and the device is deleted, not reclaimed", async () => {
    const env = await withDaemon({ configOverrides: { lease: { defaultTtlMs: 120_000 } } });
    await prepare(env);
    const held = await lease(env, "ios");

    await script(env, "ios", [{ deviceId: held.driverDeviceId, runState: "stopped" }]);
    await restart(env);

    expect(await renewError(env, held.leaseId)).toBe("UNKNOWN_LEASE");
    const ended = await leaseEvents(env, held.leaseId);
    expect(ended.map((entry) => entry.event)).toEqual(["lease.released"]);
    expect(ended[0]?.payload).toMatchObject({ leaseId: held.leaseId, reason: "device-lost" });
    await waitForDeviceState(env, held.driverDeviceId, "deleted");
    expect(await destroyCalls(env, held.driverDeviceId)).toHaveLength(1);
    expect(await reclaimCalls(env, held.driverDeviceId)).toEqual([]);
  });

  it("a daemon restarted after its leased device was removed from the scripted reality ends the lease, emits device.deleted with initiator doctor, and the fake driver log shows no reclaim call for it", async () => {
    const env = await withDaemon({ configOverrides: { lease: { defaultTtlMs: 120_000 } } });
    await prepare(env);
    const held = await lease(env, "ios");

    await script(env, "ios", []);
    await restart(env);

    expect(await renewError(env, held.leaseId)).toBe("UNKNOWN_LEASE");
    const ended = await leaseEvents(env, held.leaseId);
    expect(ended[0]?.payload).toMatchObject({ leaseId: held.leaseId, reason: "device-lost" });
    const deleted = (await env.events()).filter((entry) => entry.event === "device.deleted");
    expect(deleted.map((entry) => entry.payload)).toEqual([
      { deviceId: held.deviceId, initiator: "doctor", physical: false },
    ]);
    expect(await reclaimCalls(env, held.driverDeviceId)).toEqual([]);
  });

  it("a daemon restarted with a leased device scripted running keeps the lease, and a renew of it succeeds", async () => {
    const env = await withDaemon({ configOverrides: { lease: { defaultTtlMs: 120_000 } } });
    await prepare(env);
    const held = await lease(env, "ios");

    await script(env, "ios", [{ deviceId: held.driverDeviceId, runState: "running" }]);
    await restart(env);

    const renewed = await env.cli(["lease", "renew", held.leaseId]);
    expect(renewed.code, renewed.stderr).toBe(0);
    expect((renewed.json as { ttlDeadline: number }).ttlDeadline).toBeGreaterThan(held.ttlDeadline);
    expect(await leaseEvents(env, held.leaseId)).toEqual([]);
    expect(await reclaimCalls(env, held.driverDeviceId)).toEqual([]);
  });

  it("a lease whose deadline passed while the daemon was down emits lease.expired at the restart and no lease.released, and with its device scripted running it is deleted, not reclaimed", async () => {
    const env = await withDaemon();
    await prepare(env);
    const held = await lease(env, "ios", "2s");

    await script(env, "ios", [{ deviceId: held.driverDeviceId, runState: "running" }]);
    await stopDaemon(env);
    await waitFor(() => Date.now() > held.ttlDeadline, { label: "lease deadline passed" });
    expect((await env.startDaemon()).code).toBe(0);

    const ended = await leaseEvents(env, held.leaseId);
    expect(ended.map((entry) => entry.event)).toEqual(["lease.expired"]);
    await waitForDeviceState(env, held.driverDeviceId, "deleted");
    expect(await destroyCalls(env, held.driverDeviceId)).toHaveLength(1);
    expect(await reclaimCalls(env, held.driverDeviceId)).toEqual([]);
  });
});
