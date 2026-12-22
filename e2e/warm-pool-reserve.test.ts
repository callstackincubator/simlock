import { describe, expect, it } from "vitest";

import { events, withDaemon, type TestEnv } from "./helpers/index.js";

const IOS = { availableOsVersions: ["18.4"], knownModels: ["iPhone 16"] };
const LEASE = ["lease", "--platform", "ios", "--device", "iPhone 16", "--os", "18.4"] as const;

interface Grant {
  readonly lease: { readonly id: string };
  readonly device: { readonly id: string; readonly driverDeviceId: string };
}

async function lease(env: TestEnv, agent: string, extra: readonly string[] = []): Promise<Grant> {
  const result = await env.cli([...LEASE, "--agent-id", agent, ...extra, "--detach"]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as Grant;
}

async function deviceStates(env: TestEnv): Promise<readonly string[]> {
  const listed = await env.cli(["list", "--devices"]);
  return (listed.json as { readonly state: string }[]).map((device) => device.state);
}

async function makeReadyCalls(env: TestEnv): Promise<number> {
  return (await env.driverLog.calls()).filter((call) => call.operation === "makeReady").length;
}

async function untilQuiet(env: TestEnv): Promise<void> {
  const snapshot = async () =>
    `${await makeReadyCalls(env)}:${(await deviceStates(env)).join(",")}`;
  let last = await snapshot();
  let stableSince = Date.now();
  for (let waited = 0; waited < 30_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const now = await snapshot();
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 2_000) return;
  }
  throw new Error("the warm pool never went quiet");
}

async function eventsNamed(env: TestEnv, name: string): Promise<readonly { payload: unknown }[]> {
  return (await events(env.env)).filter((entry) => entry.event === name);
}

describe("warm pool reserve and requests that wait for a booting device", () => {
  it("with reserveRunning.ios 1 and an iOS running limit of 3, three released leases are deleted and leave two new devices warm", async () => {
    const env = await withDaemon({
      configOverrides: {
        limits: { maxRunning: 3, ios: { maxDevices: 3, maxRunning: 3 } },
        warmPool: { enabled: true, reserveRunning: { ios: 1 } },
      },
      driverScript: { ios: IOS },
    });
    const [first, second, third] = [
      await lease(env, "agent-a"),
      await lease(env, "agent-b"),
      await lease(env, "agent-c"),
    ];
    const readyBefore = (await eventsNamed(env, "device.ready")).length;
    // why: A slow boot, so a pool boot that wrongly starts is still running, and logged, at the check.
    await env.driverScript.merge({ ios: { latencyMs: { makeReady: 3_000 } } });

    // why: two leases still held leave no slot above the reserve, so no device is made for the first.
    expect((await env.cli(["release", first.lease.id])).code).toBe(0);
    await env.expectEvents(["lease.released", "device.deleted"]);
    expect((await deviceStates(env)).filter((state) => state === "deleted")).toHaveLength(1);
    expect(await deviceStates(env)).not.toContain("provisioning");
    expect(await makeReadyCalls(env)).toBe(3);
    expect(await eventsNamed(env, "device.ready")).toHaveLength(readyBefore);

    await env.driverScript.merge({ ios: { latencyMs: { makeReady: 0 } } });
    expect((await env.cli(["release", second.lease.id])).code).toBe(0);
    expect((await env.cli(["release", third.lease.id])).code).toBe(0);
    await untilQuiet(env);

    // why: Exact counts: a third wrongful boot, or a missing one, changes them.
    expect(await makeReadyCalls(env)).toBe(5);
    const states = await deviceStates(env);
    expect(states.filter((state) => state === "ready")).toHaveLength(2);
    expect(states.filter((state) => state === "deleted")).toHaveLength(3);
    expect(states).not.toContain("shutdown");
    expect(await eventsNamed(env, "device.ready")).toHaveLength(readyBefore + 2);
    const status = await env.cli(["status", "--json"]);
    expect(status.json).toMatchObject({ capacity: { ios: { warm: 2 } } });
  });
});
