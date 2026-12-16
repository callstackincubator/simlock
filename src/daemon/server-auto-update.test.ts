import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { FakeNpmCli, FakeUpdaterLauncher } from "../ports/service/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import {
  createClient,
  createHarness,
  flush,
  hello,
  leaseIdOf,
  stopTestDaemons,
} from "./test-server.js";

afterEach(stopTestDaemons);

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function utcMinuteOfDay(epochMs: number): number {
  return Math.floor((epochMs % DAY_MS) / 60_000);
}

function npmWith(published: Record<string, string>, latest: string): FakeNpmCli {
  return new FakeNpmCli({
    view: [{ ok: true, output: latest }],
    globalRoot: [{ ok: true, output: "/opt" }],
    versions: [{ ok: true, value: ["0.11.0", ...Object.keys(published)] }],
    times: [{ ok: true, value: { "0.11.0": "2026-11-01T00:00:00.000Z", ...published } }],
    field: [{ ok: true, value: null }],
  });
}

describe("a lone worker with update.auto on", () => {
  async function rig(
    config: { auto: "latest" | "patch"; window?: string },
    gateway: { url: string; token: string } | undefined = undefined,
    leaseConfig: { defaultTtlMs: number } | undefined = undefined,
  ) {
    const npm = npmWith({ "0.12.0": "2026-12-11T12:00:00.000Z" }, "0.12.0");
    const launcher = new FakeUpdaterLauncher();
    const clock = new FakeClock(NOW);
    const harness = await createHarness({
      clock,
      iosMaxDevices: 1,
      ...(leaseConfig === undefined ? {} : { lease: leaseConfig }),
      config: { update: config, ...(gateway === undefined ? {} : { gateway }) },
      update: { npm, launcher, version: "0.11.0", localMinuteOfDay: utcMinuteOfDay },
    });
    const started: unknown[] = [];
    harness.eventBus.subscribe("daemon.update-started", (envelope) => {
      started.push(envelope.payload);
    });
    const client = await createClient(harness.socketPath);
    await hello(client);
    const lease = async (requesterId: string) =>
      client.request("lease.request", {
        requesterId,
        model: "iPhone 16",
        osVersion: "26.5",
        platform: "ios",
      });
    return { ...harness, client, clock, launcher, lease, npm, started };
  }

  it("starts the update as simlock update would at an idle moment inside its window, and daemon.update-started says automatic", async () => {
    const idle = await rig({ auto: "latest" });
    await advanceUntil(idle.clock, () => idle.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(idle.launcher.launches).toMatchObject([
      { from: "0.11.0", to: "0.12.0", role: "worker" },
    ]);
    expect(idle.started).toEqual([
      { from: "0.11.0", to: "0.12.0", forced: false, automatic: true },
    ]);
    idle.clock.advance(60 * 60_000);
    expect(idle.launcher.launches).toHaveLength(1);

    const windowed = await rig({ auto: "latest", window: "02:00-05:00" });
    windowed.clock.advance(13 * 60 * 60_000);
    await flush();
    expect(windowed.launcher.launches).toEqual([]);
    await advanceUntil(windowed.clock, () => windowed.launcher.launches.length > 0, {
      withinMs: 2 * 60 * 60_000,
      stepMs: 60_000,
    });
    expect(windowed.clock.now()).toBeGreaterThanOrEqual(Date.parse("2026-12-17T02:00:00.000Z"));
    expect(windowed.clock.now()).toBeLessThan(Date.parse("2026-12-17T05:00:00.000Z"));

    const busy = await rig({ auto: "latest" }, undefined, { defaultTtlMs: 3_600_000 });
    const holder = leaseIdOf(await busy.lease("holder"));
    const behind = busy.lease("behind");
    await flush();
    busy.clock.advance(30 * 60_000);
    await flush();
    expect(busy.launcher.launches, "a lease is held and a request waits").toEqual([]);
    await busy.client.request("lease.release", { leaseId: holder });
    const granted = leaseIdOf(await behind);
    await flush();
    expect(busy.launcher.launches, "the queued request took the lease").toEqual([]);
    await busy.client.request("lease.release", { leaseId: granted });
    await expect.poll(() => busy.launcher.launches.length).toBe(1);
    expect(busy.clock.now()).toBe(NOW + 30 * 60_000);

    const joined = await rig({ auto: "latest" }, { url: "https://gateway.test", token: "t" });
    joined.clock.advance(DAY_MS);
    await flush();
    expect(joined.launcher.launches).toEqual([]);
  });
});

describe("status.get on a worker", () => {
  const off = {
    policy: "off",
    window: null,
    minAgeMs: 259_200_000,
    managedBy: null,
    lastUpdate: null,
    lastSkip: null,
    paused: false,
    halted: null,
  };
  async function autoUpdateOf(
    config: NonNullable<Parameters<typeof createHarness>[0]>["config"],
  ): Promise<unknown> {
    const harness = await createHarness(config === undefined ? {} : { config });
    const client = await createClient(harness.socketPath);
    await hello(client);
    const status = await client.request("status.get", {});
    return (status.payload as { daemon: { autoUpdate?: unknown } }).daemon.autoUpdate;
  }

  it("carries the automatic update policy as autoUpdate, and says a joined worker is managed by its gateway", async () => {
    expect(await autoUpdateOf(undefined)).toEqual(off);
    expect(await autoUpdateOf({ update: { auto: "latest", window: "02:00-05:00" } })).toEqual({
      ...off,
      policy: "latest",
      window: "02:00-05:00",
    });
    expect(
      await autoUpdateOf({
        update: { auto: "patch", minAgeMs: 0 },
        gateway: { url: "https://gateway.test", token: "t" },
      }),
    ).toEqual({ ...off, policy: "patch", minAgeMs: 0, managedBy: "gateway" });
  });
});
