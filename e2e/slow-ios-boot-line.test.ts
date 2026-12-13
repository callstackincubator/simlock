import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { waitForDeviceState, withDaemon } from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";
import { iosDeviceSet, setDevices, sweepStaleDeviceSets } from "./helpers/ios-device-set.js";

interface Grant {
  readonly lease: string;
  readonly udid: string;
  readonly grantedAfterMs: number;
}

interface CatalogPlatform {
  readonly platform: string;
  readonly models: readonly string[];
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
}

interface Turn {
  readonly started: number;
  readonly ended: number | undefined;
}

interface StateSample {
  readonly udid: string;
  readonly state: string;
  readonly before: number;
  readonly after: number;
}

const BURST_SIZE = 4;
const TURN_LINE = /^ios boot line: (\S+) turn (started|ended) after/;

async function catalogModelAndOs(env: TestEnv): Promise<{ model: string; os: string }> {
  const catalog = await env.cli(["catalog", "--json", "--platform", "ios"]);
  expect(catalog.code, `catalog failed: ${catalog.stderr}`).toBe(0);
  const platforms = (catalog.json as { platforms: CatalogPlatform[] }).platforms;
  const iosCatalog = platforms.find((platform) => platform.platform === "ios");
  const model = iosCatalog?.models.find(
    (name) => (iosCatalog.modelRuntimes[name]?.length ?? 0) > 0,
  );
  expect(model, "simlock catalog paired no iOS model with an installed runtime").toBeDefined();
  const os = [...(iosCatalog?.modelRuntimes[model as string] ?? [])].sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }),
  )[0];
  return { model: model as string, os: os as string };
}

/** why: one lease sent through the CLI; the time it took to be granted is the figure the run prints. */
async function leaseDetached(
  env: TestEnv,
  target: { readonly model: string; readonly os: string },
  mode: "slim" | "full",
  agentId: string,
  sentAt: number,
): Promise<Grant> {
  const lease = await env.cli(
    [
      "lease",
      "--platform",
      "ios",
      "--device",
      target.model,
      "--os",
      target.os,
      "--mode",
      mode,
      "--agent-id",
      agentId,
      "--detach",
    ],
    { timeout: 900_000 },
  );
  expect(lease.code, `lease ${agentId} failed: ${lease.stderr}`).toBe(0);
  const grant = lease.json as { device: { driverDeviceId: string }; lease: { id: string } };
  return {
    grantedAfterMs: Date.now() - sentAt,
    lease: grant.lease.id,
    udid: grant.device.driverDeviceId,
  };
}

/** why: a release answers before the simulator is deleted, and one still `reclaiming` holds a running slot (`src/core/capacity/limits.ts:15`). */
async function releaseAll(env: TestEnv, grants: readonly Grant[]): Promise<void> {
  for (const grant of grants) {
    const released = await env.cli(["release", grant.lease]);
    expect(released.code, `release failed: ${released.stderr}`).toBe(0);
  }
  for (const grant of grants) {
    await waitForDeviceState(env, grant.udid, "deleted", { timeout: 120_000 });
  }
}

/** why: the daemon's debug lines of the boot line, by simulator, in the order they were written. */
async function turnsInLog(env: TestEnv): Promise<Map<string, Turn[]>> {
  const log = await readFile(env.logPath, "utf8").catch(() => "");
  const turns = new Map<string, Turn[]>();
  for (const line of log.split("\n")) {
    if (line.trim() === "") continue;
    let record: { message?: unknown; timestamp?: unknown };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    const match = TURN_LINE.exec(String(record.message));
    if (match === null || typeof record.timestamp !== "number") continue;
    const udid = match[1] as string;
    const list = turns.get(udid) ?? [];
    if (match[2] === "started") list.push({ started: record.timestamp, ended: undefined });
    else if (list.length > 0) {
      const last = list[list.length - 1] as Turn;
      list[list.length - 1] = { started: last.started, ended: record.timestamp };
    }
    turns.set(udid, list);
  }
  return turns;
}

/** why: a copy is made before the line, so only a simulator that is Booting or Booted has begun its boot. */
const BOOT_STATES = new Set(["Booting", "Booted"]);

async function burst(
  env: TestEnv,
  context: { skip: (reason: string) => never },
  target: { readonly model: string; readonly os: string },
  mode: "slim" | "full",
): Promise<readonly Grant[]> {
  const deviceSet = iosDeviceSet(env.home);
  const samples: StateSample[] = [];
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const before = Date.now();
      const devices = await setDevices(deviceSet).catch(() => []);
      const after = Date.now();
      for (const device of devices) {
        samples.push({ udid: device.udid, state: device.state, before, after });
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  })();

  const sentAt = Date.now();
  const sent = Array.from({ length: BURST_SIZE }, (_, index) =>
    leaseDetached(env, target, mode, `boot-line-${mode}-${String(index)}`, sentAt),
  );
  const settled = Promise.all(sent);
  void settled.catch(() => undefined);

  // why: a request that waits for a slot, RAM or memory pressure did not boot together with the others, so the run proves nothing about the line.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const status = await env.cli(["status", "--json"]);
  const waiting = (status.json as { waiting?: { reason?: string }[] } | undefined)?.waiting ?? [];
  const blocked = waiting.find((request) => request.reason !== undefined);
  if (blocked !== undefined) {
    polling = false;
    await poller;
    await settled.catch(() => undefined);
    return context.skip(`a request waits for a reason before the burst booted: ${blocked.reason}`);
  }

  const grants = await settled;
  polling = false;
  await poller;

  const turns = await turnsInLog(env);
  const windows = grants.map((grant) => {
    const own = turns.get(grant.udid) ?? [];
    expect(own, `${mode}: simulator ${grant.udid} has exactly one boot line turn`).toHaveLength(1);
    const turn = own[0] as Turn;
    expect(turn.ended, `${mode}: ${grant.udid}'s turn ended`).toBeDefined();
    return { udid: grant.udid, started: turn.started, ended: turn.ended as number };
  });
  const ordered = [...windows].sort((a, b) => a.started - b.started);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1] as { ended: number };
    const next = ordered[index] as { started: number; udid: string };
    expect(
      next.started,
      `${mode}: ${next.udid} took its turn before the one ahead ended`,
    ).toBeGreaterThanOrEqual(previous.ended);
  }
  for (const window of windows) {
    const first = samples.find(
      (sample) => sample.udid === window.udid && BOOT_STATES.has(sample.state),
    );
    expect(first, `${mode}: the poll saw ${window.udid} boot`).toBeDefined();
    expect(
      (first as StateSample).after,
      `${mode}: ${window.udid} was Booting before its turn started`,
    ).toBeGreaterThanOrEqual(window.started);
    expect(
      (first as StateSample).before,
      `${mode}: ${window.udid} was first seen Booting after its turn ended`,
    ).toBeLessThanOrEqual(window.ended);
  }

  const times = grants.map((grant) => grant.grantedAfterMs);
  const mean = times.reduce((sum, time) => sum + time, 0) / times.length;
  process.stdout.write(
    `boot line, ${mode}: first granted ${(Math.min(...times) / 1_000).toFixed(1)} s, mean ${(mean / 1_000).toFixed(1)} s, last ${(Math.max(...times) / 1_000).toFixed(1)} s\n`,
  );
  return grants;
}

describe.skipIf(process.platform !== "darwin")(
  "iOS boot line (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "four slim and then four full leases sent at once are all granted, and each simulator's boot takes its own turn, never together with another's",
      { timeout: 3_600_000 },
      async (context) => {
        await sweepStaleDeviceSets();
        const env = await withDaemon({
          configOverrides: { log: { level: "debug" } },
          driver: "real",
        });
        const target = await catalogModelAndOs(env);

        // why: the first lease of each kind makes its seed, whose throwaway boot also takes a turn; the bursts then start from seeds that exist.
        const primed: Grant[] = [];
        for (const mode of ["slim", "full"] as const) {
          primed.push(await leaseDetached(env, target, mode, `boot-line-seed-${mode}`, Date.now()));
        }
        await releaseAll(env, primed);

        const slim = await burst(env, context, target, "slim");
        await releaseAll(env, slim);

        const full = await burst(env, context, target, "full");
        await releaseAll(env, full);
      },
    );
  },
);
