import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { events, waitFor, withDaemon, type TestEnv } from "./helpers/index.js";

const IPHONE_17 = { count: 1, model: "iPhone 17", osVersion: "26.0", platform: "ios" } as const;
const IOS = { availableOsVersions: ["26.0"], knownModels: ["iPhone 15", "iPhone 16", "iPhone 17"] };

interface Device {
  readonly id: string;
  readonly driverDeviceId: string;
  readonly state: string;
  readonly spec: { readonly model: string };
}

async function devices(env: TestEnv): Promise<readonly Device[]> {
  const listed = await env.cli(["list", "--devices"]);
  expect(listed.code, listed.stderr).toBe(0);
  return listed.json as Device[];
}

async function untilDevices(
  env: TestEnv,
  matches: (rows: readonly Device[]) => boolean,
  label: string,
  timeout = 30_000,
): Promise<void> {
  let last: readonly Device[] = [];
  await waitFor(
    async () => {
      last = await devices(env);
      return matches(last);
    },
    {
      label: () => `${label}; last saw ${JSON.stringify(last.map((row) => [row.id, row.state]))}`,
      timeout,
    },
  );
}

async function lease(env: TestEnv, agent: string, model: string) {
  const result = await env.cli([
    "lease",
    "--platform",
    "ios",
    "--device",
    model,
    "--os",
    "26.0",
    "--agent-id",
    agent,
    "--detach",
  ]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as { readonly lease: { readonly id: string }; readonly device: Device };
}

async function named(env: TestEnv, ...names: string[]) {
  return (await events(env.env)).filter((entry) => names.includes(entry.event));
}

describe("warm pool targets", () => {
  it("with a target of two iPhone 17 and no devices, keeps two ready one boot after the other, and grants the first lease without a boot", async () => {
    const env = await withDaemon({
      configOverrides: {
        warmPool: { enabled: true, maxConcurrentBoots: 1, targets: [{ ...IPHONE_17, count: 2 }] },
      },
      driverScript: { ios: { ...IOS, latencyMs: { makeReady: 300 } } },
    });

    await untilDevices(
      env,
      (rows) => rows.filter((row) => row.state === "ready").length === 2,
      "two iPhone 17 are ready",
    );

    const order = (await named(env, "device.provisioned", "device.ready")).map(
      (entry) => entry.event,
    );
    expect(order).toEqual([
      "device.provisioned",
      "device.ready",
      "device.provisioned",
      "device.ready",
    ]);
    expect((await devices(env)).map((row) => row.spec.model)).toEqual(["iPhone 17", "iPhone 17"]);

    await env.driverLog.clear();
    const granted = await lease(env, "first", "iPhone 17");

    const [leased] = await named(env, "lease.granted");
    expect(leased?.payload).toMatchObject({ source: "warm" });
    expect(granted.device.spec.model).toBe("iPhone 17");
    await untilDevices(
      env,
      (rows) =>
        rows.filter((row) => row.state === "ready").length === 2 &&
        rows.filter((row) => row.state === "leased").length === 1,
      "a third iPhone 17 is created to keep two ready",
    );
  });

  it("with a target naming an OS that is not installed under downloads.policy always, starts no install and logs the target short with runtime-missing", async () => {
    const env = await withDaemon({
      configOverrides: {
        downloads: { policy: "always" },
        warmPool: { enabled: true, targets: [{ ...IPHONE_17, osVersion: "27.0" }] },
      },
      driverScript: { ios: IOS },
    });

    await waitFor(async () => (await readFile(env.logPath, "utf8")).includes("runtime-missing"), {
      label: "the daemon logs the target as short with runtime-missing",
    });

    expect(await named(env, "component.install-started")).toEqual([]);
    expect(await named(env, "device.provisioned")).toEqual([]);
    expect(
      (await env.driverLog.calls()).filter((call) => call.operation === "installComponent"),
    ).toEqual([]);
  });

  it("under lease.identity.ios fresh with a target of one, has one ready device before any lease, and after a lease and release has deleted it and readied a new one", async () => {
    const env = await withDaemon({
      configOverrides: {
        lease: { identity: { ios: "fresh" } },
        limits: { ios: { maxDevices: 1, maxRunning: 2 }, maxRunning: 2 },
        warmPool: { enabled: true, targets: [IPHONE_17] },
      },
      driverScript: { ios: IOS },
    });
    await untilDevices(
      env,
      (rows) => rows.length === 1 && rows[0]?.state === "ready",
      "one ready device before any lease",
    );
    const [first] = await devices(env);

    const granted = await lease(env, "fresh", "iPhone 17");
    expect(granted.device.id).toBe(first?.id);
    expect((await env.cli(["release", granted.lease.id])).code).toBe(0);

    await untilDevices(
      env,
      (rows) =>
        rows.find((row) => row.id === first?.id)?.state === "deleted" &&
        rows.filter((row) => row.state === "ready" && row.id !== first?.id).length === 1,
      "the spent device is deleted and a new one is ready",
    );
  });
});
