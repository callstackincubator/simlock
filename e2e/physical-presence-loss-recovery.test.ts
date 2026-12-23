import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { waitFor } from "./helpers/index.js";
import {
  ABSENT,
  AGENT_APPS,
  ENROLLED,
  firstPayload,
  named,
  payloadsOf,
  physicalLeaseArgs,
  presenceReadTimes,
  queuedAtFirst,
  rowInState,
  rowOf,
  rowWhere,
  setPresence,
  startPresence,
  until,
} from "./helpers/physical-presence.js";
import { HELD_LEASE, LEASED } from "./helpers/physical-state.js";

const SLOW_RETRY = { warmPool: { quarantine: { retryBackoffMs: 60_000 } } };
const INSTALLED = [...ENROLLED, ...AGENT_APPS];

async function releaseHeld(env: Awaited<ReturnType<typeof startPresence>>): Promise<void> {
  const released = await env.cli(["release", "lse_pheld"]);
  expect(released.code, released.stderr).toBe(0);
}

describe("a physical reclaim that fails while the device is gone makes it absent", () => {
  it("a released physical device whose reclaim fails while it is present is still quarantined", async () => {
    const env = await startPresence(
      [{ script: { installed: INSTALLED, present: true }, seed: LEASED }],
      { config: SLOW_RETRY, failReclaim: true, leases: [HELD_LEASE(600_000)] },
    );
    await releaseHeld(env);

    const row = await rowInState(env, LEASED.id, "quarantined");

    expect(row?.state).toBe("quarantined");
    expect(await payloadsOf(env, "device.purge-failed")).toContainEqual(
      expect.objectContaining({ attemptedStrategy: "uninstall", deviceId: LEASED.id }),
    );
    expect(await payloadsOf(env, "device.quarantined")).toContainEqual(
      expect.objectContaining({ deviceId: LEASED.id }),
    );
    expect(await named(env, "device.absence-detected")).toEqual([]);
  });
});

describe("a daemon restart alone never ends a physical lease", () => {
  it("a daemon restarted with a leased physical device present keeps the lease, and a renew succeeds", async () => {
    const env = await startPresence([{ script: { present: true }, seed: LEASED }], {
      leases: [HELD_LEASE(600_000)],
    });
    await env.restartDaemon();

    const reads = await until(
      () => presenceReadTimes(env, LEASED.driverDeviceId),
      (times) => times.length >= 3,
    );
    expect(reads.length, "the new daemon reads it present").toBeGreaterThanOrEqual(3);
    expect((await rowOf(env, LEASED.id))?.state).toBe("leased");
    const renewed = await env.cli(["lease", "renew", "lse_pheld"]);
    expect(renewed.code, renewed.stderr).toBe(0);
    expect((await rowOf(env, LEASED.id))?.state).toBe("leased");
    expect(await named(env, "lease.released", "device.absence-detected")).toEqual([]);
  });

  it("a daemon restarted with a leased physical device not present keeps the lease until the new daemon has read it not present health.stableObservations times, then ends it device-lost", async () => {
    const env = await startPresence([{ script: { present: true }, seed: LEASED }], {
      health: { probeIntervalMs: 500, stableObservations: 3 },
      leases: [HELD_LEASE(600_000)],
    });
    expect((await env.cli(["daemon", "stop"])).code).toBe(0);
    await waitFor(() => !existsSync(env.socketPath), { label: "daemon socket removed" });
    await setPresence(env, LEASED, { present: false });
    await env.driverLog.clear();
    const started = await env.startDaemon();
    expect(started.code, started.stderr).toBe(0);

    expect((await rowOf(env, LEASED.id))?.state, "the lease is kept at start").toBe("leased");
    const lost = await until(
      () => payloadsOf(env, "device.absence-detected"),
      (list) => list.length > 0,
    );

    expect(lost[0]).toMatchObject({ deviceId: LEASED.id, previousState: "leased" });
    expect(await payloadsOf(env, "lease.released")).toEqual([
      expect.objectContaining({ leaseId: "lse_pheld", reason: "device-lost" }),
    ]);
    const absenceAt = (await named(env, "device.absence-detected"))[0]?.timestamp ?? 0;
    const readsBefore = (await presenceReadTimes(env, LEASED.driverDeviceId)).filter(
      (time) => time <= absenceAt,
    );
    expect(readsBefore.length).toBeGreaterThanOrEqual(3);
  });
});

describe("device add and device remove work on an absent device", () => {
  it("device remove of an absent device makes it deleted with device.deleted initiator operator, and a queued physical request whose last match it was fails with UNKNOWN_MODEL", async () => {
    const env = await startPresence([{ script: { present: false }, seed: ABSENT }], {
      health: { probeIntervalMs: 3_000 },
    });
    const waiter = env.cliBackground(physicalLeaseArgs("queued-agent"));
    expect(await queuedAtFirst(waiter), "the request is queued on the absent device").toBe(true);

    const removed = await env.cli(["device", "remove", ABSENT.driverDeviceId]);

    expect(removed.code, removed.stderr).toBe(0);
    const row = await rowWhere(env, ABSENT.id, (candidate) => candidate?.state !== "absent");
    expect(["deleted", undefined]).toContain(row?.state);
    expect(await firstPayload(env, "device.deleted")).toMatchObject({
      deviceId: ABSENT.id,
      initiator: "operator",
      physical: true,
    });
    const ended = await waiter.waitForExit(15_000);
    expect(ended.code, ended.stderr).toBe(12);
    expect(ended.error?.code).toBe("UNKNOWN_MODEL");
  });
});
