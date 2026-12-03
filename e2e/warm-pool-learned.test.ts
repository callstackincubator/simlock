import { describe, expect, it } from "vitest";

import { events, waitFor, withDaemon, type TestEnv } from "./helpers/index.js";

const IOS = {
  availableOsVersions: ["18.4"],
  knownModels: ["iPhone 16"],
} as const;

interface Device {
  readonly id: string;
  readonly state: string;
}

interface Grant {
  readonly lease: { readonly id: string };
  readonly device: Device;
}

async function devices(env: TestEnv): Promise<readonly Device[]> {
  const listed = await env.cli(["list", "--devices"]);
  expect(listed.code, listed.stderr).toBe(0);
  return listed.json as Device[];
}

async function live(env: TestEnv): Promise<readonly Device[]> {
  return (await devices(env)).filter((device) => device.state !== "deleted");
}

async function ready(env: TestEnv): Promise<boolean> {
  const present = await live(env);
  return present.length === 1 && present.every((device) => device.state === "ready");
}

async function lease(env: TestEnv, agent: string): Promise<Grant> {
  const result = await env.cli([
    "lease",
    "--platform",
    "ios",
    "--device",
    "iPhone 16",
    "--os",
    "18.4",
    "--agent-id",
    agent,
    "--detach",
  ]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as Grant;
}

async function grants(env: TestEnv): Promise<readonly { payload: { source: string } }[]> {
  return (await events(env.env)).filter((entry) => entry.event === "lease.granted") as never;
}

describe("a worker with no targets keeps the kinds it has leased", () => {
  it("makes a spare copy while the first lease is held, grants the next lease of its kind warm, and makes a new ready copy in place of the deleted one after a release", async () => {
    const env = await withDaemon({
      configOverrides: {
        limits: { maxRunning: 2, ios: { maxDevices: 2, maxRunning: 2 } },
        warmPool: { enabled: true },
      },
      driverScript: { ios: IOS },
    });
    const first = await lease(env, "a1");
    await waitFor(async () => (await live(env)).some((device) => device.state === "ready"), {
      label: "the pool makes a spare copy while the first lease is held",
    });
    const second = await lease(env, "a2");
    expect(second.device.id).not.toBe(first.device.id);
    expect((await grants(env)).map((entry) => entry.payload.source)).toEqual([
      "provisioned",
      "warm",
    ]);

    expect((await env.cli(["release", first.lease.id])).code).toBe(0);
    await waitFor(async () => (await live(env)).some((device) => device.state === "ready"), {
      label: "the pool makes a new ready copy of the released kind",
    });
    const kept = (await live(env)).find((device) => device.state === "ready");
    expect(kept?.id).not.toBe(first.device.id);
    expect(kept?.id).not.toBe(second.device.id);
  });
  it("shuts the device down when the pool is off and boots it again from the record when the pool is back on, before any lease", async () => {
    const env = await withDaemon({
      configOverrides: {
        limits: { maxRunning: 2, ios: { maxDevices: 2, maxRunning: 2 } },
        warmPool: { enabled: true },
      },
      driverScript: { ios: IOS },
    });
    const first = await lease(env, "a1");
    expect((await env.cli(["release", first.lease.id])).code).toBe(0);
    await waitFor(() => ready(env), { label: "the pool makes a new device of the released kind" });

    await env.withConfig({ warmPool: { enabled: false } }, async () => {
      await waitFor(async () => (await live(env)).every((device) => device.state === "shutdown"), {
        label: "the pool being off shuts the device down",
      });
    });

    await waitFor(async () => (await live(env)).map((device) => device.state).join() === "ready", {
      label: "the record boots the device again before any lease",
    });
    expect((await grants(env)).map((entry) => entry.payload.source)).toEqual(["provisioned"]);
  });

  it("boots nothing after simlock nuke --yes and a restart", async () => {
    const env = await withDaemon({
      configOverrides: {
        limits: { maxRunning: 2, ios: { maxDevices: 2, maxRunning: 2 } },
        warmPool: { enabled: true },
      },
      driverScript: { ios: IOS },
    });
    const first = await lease(env, "a1");
    expect((await env.cli(["release", first.lease.id])).code).toBe(0);
    await waitFor(() => ready(env), { label: "the pool makes a new device of the released kind" });

    const nuked = await env.cli(["nuke", "--yes"]);
    expect(nuked.code, nuked.stderr).toBe(0);
    await env.restartDaemon();
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    expect((await live(env)).filter((device) => device.state !== "shutdown")).toEqual([]);
  });
});
