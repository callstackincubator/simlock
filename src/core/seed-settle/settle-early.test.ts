import { describe, expect, it, vi } from "vitest";

import type { DeviceRequest } from "../../driver-api/index.js";
import {
  type SettlerRig,
  bootDevice,
  deferred,
  expectSettled,
  flush,
  iphoneSpec,
  leaseReservation,
  minute,
  none,
  quick,
  reserved,
  seedEvents,
  settledResult,
  settlerRig,
} from "./test-rig.js";

const pixel = { model: "Pixel 9", osVersion: "36" };
const virtual = { model: "iPhone 17", osVersion: "26.5", platform: "ios" } as const;
const failure = { code: "NO_CAPACITY", message: "No device capacity is currently available" };

/** why: the grant the registry stores for a request a lease answered, on a device the test booted. */
const grantOn = async (rig: SettlerRig) => {
  const device = rig.harness.registry.snapshot.devices.find(({ id }) => id !== undefined);
  if (device === undefined) throw new Error("the test booted no device");
  return {
    device,
    environment: {},
    lease: {
      deviceId: device.id,
      grantedAt: 0,
      id: "lse_1",
      idChosenByRequester: false,
      lastRenewedAt: 0,
      ownerId: "a",
      requesterId: "a",
      ttlDeadline: 900_000,
      ttlMs: 900_000,
    },
    timing: {
      estimatedBootMs: 0,
      estimatedProvisionMs: 0,
      estimatedReadyMs: 0,
      estimatedReclaimMs: 0,
    },
  };
};
const outcomes = ["cancelled", "failed", "granted"] as const;
const outcomeOf = async (rig: SettlerRig, state: (typeof outcomes)[number]) =>
  state === "granted"
    ? ({ grant: await grantOn(rig), state } as const)
    : state === "failed"
      ? ({ failure, state } as const)
      : ({ state } as const);

const open = (rig: SettlerRig, request: DeviceRequest = virtual) =>
  rig.harness.registry.createLeaseRequest({ ownerId: "a", request, requesterId: "a" });

describe("seed settler: an early settle", () => {
  it("starts a background settle of an Android quick seed with a lease at a check that is not quiet, once nothing holds it back", async () => {
    const rig = await settlerRig();
    const seen = seedEvents(rig);
    rig.android.sources = [quick("pixel-seed", 1, pixel)];
    await rig.started();
    await rig.advance(4 * minute);
    await bootDevice(rig);
    await rig.advance(minute);
    expect(
      rig.android.settles.map((call) => call.sourceId),
      "a device booted a minute ago",
    ).toEqual(["pixel-seed"]);
    expect(seen[0]).toMatchObject({
      event: "seed.settle-started",
      payload: { leases: 1, platform: "android", sourceId: "pixel-seed", trigger: "background" },
    });
  });

  it("lists the early drivers' seeds while the worker is not quiet only after start, a new device, a settle's or a nuke's end, or 5 minutes, and decides on the last listing in between", async () => {
    /** why: a worker that is not quiet at the first check: a device booted a minute before it. */
    const busy = async () => {
      const rig = await settlerRig();
      await rig.started();
      await rig.advance(4 * minute);
      await bootDevice(rig);
      return rig;
    };
    const first = await busy();
    await first.advance(minute);
    expect(
      { android: first.android.listCalls, ios: first.ios.listCalls },
      "the first check lists the early driver only",
    ).toEqual({ android: 1, ios: 0 });
    first.pressure.reading(none);
    leaseReservation(first).release();
    await flush();
    expect(first.android.listCalls, "a memory reading and a boot that came and went").toBe(1);
    await bootDevice(first);
    first.pressure.reading(none);
    await flush();
    expect(first.android.listCalls, "a new device").toBe(2);
    for (let step = 0; step < 5; step += 1) {
      await first.advance(50_000);
      leaseReservation(first).release();
      await flush();
    }
    expect(first.android.listCalls, "4 min 10 s after the last listing").toBe(2);
    await first.advance(50_000);
    leaseReservation(first).release();
    await flush();
    expect(first.android.listCalls, "5 min after the last listing").toBe(3);
    expect(first.ios.listCalls, "an iOS driver is never listed while not quiet").toBe(0);

    const ended = await busy();
    const seen = seedEvents(ended);
    const end = deferred<ReturnType<typeof settledResult>>();
    ended.android.sources = [quick("pixel-seed", 1, pixel)];
    ended.android.settleSeed = async () => {
      const result = await end.promise;
      ended.android.sources = [];
      return result;
    };
    await ended.advance(minute);
    expect(ended.android.listCalls, "one listing found the seed").toBe(1);
    end.resolve(settledResult("pixel-seed"));
    await flush();
    expect(ended.android.listCalls, "a settle's end").toBe(2);
    expect(seen.map(({ event }) => event)).toEqual(["seed.settle-started", "seed.settle-ended"]);

    const refused = await busy();
    refused.android.sources = [quick("pixel-seed", 1, pixel)];
    refused.android.settleSeed = () => new Promise(() => undefined);
    vi.spyOn(refused.capacity, "tryReserveProvisioning").mockReturnValueOnce({
      ok: false,
      reason: "ram-budget",
    });
    await refused.advance(minute);
    expect(refused.android.settles, "the reservation was refused").toEqual([]);
    await refused.harness.registry.markDeviceMissing(
      refused.harness.registry.snapshot.virtualDevices[0]?.id ?? "",
      "test",
    );
    await flush();
    expect(refused.android.settles.map((call) => call.sourceId)).toEqual(["pixel-seed"]);
    expect(refused.android.listCalls, "a device that left needs no new listing").toBe(1);

    const nuked = await busy();
    const nukeSeen = seedEvents(nuked);
    nuked.android.sources = [quick("pixel-seed", 1, pixel)];
    vi.spyOn(nuked.capacity, "tryReserveProvisioning").mockReturnValueOnce({
      ok: false,
      reason: "ram-budget",
    });
    await nuked.advance(minute);
    await nuked.settler.holdWhile(async () => {
      nuked.android.sources = [];
    });
    await flush();
    expect(nuked.android.listCalls, "the end of a nuke lists again").toBe(2);
    expect(nukeSeen, "the seed it deleted is not settled").toEqual([]);
  });

  it("starts no background settle while a lease request for a virtual device is open, on either platform, checks again when the last one ends, and does not hold an operator's call", async () => {
    const waiting = await settlerRig();
    waiting.ios.sources = [quick("seed", 2)];
    await waiting.started();
    const first = await open(waiting);
    const second = await open(waiting);
    await waiting.advance(5 * minute);
    expect(waiting.ios.settles, "a quiet worker with two requests open").toEqual([]);
    await waiting.harness.registry.settleLeaseRequest(first.id, { state: "cancelled" });
    await flush();
    expect(waiting.ios.settles, "one of two is still open").toEqual([]);
    await waiting.harness.registry.settleLeaseRequest(second.id, { state: "cancelled" });
    await flush();
    expect(
      waiting.ios.settles.map((call) => call.sourceId),
      "settled when the last one ended, before the 5-minute timer",
    ).toEqual(["seed"]);

    for (const state of outcomes) {
      const ended = await settlerRig();
      ended.android.sources = [quick("pixel-seed", 1, pixel)];
      await ended.started();
      await bootDevice(ended);
      const request = await open(ended);
      await ended.advance(minute);
      expect(ended.android.settles, `an open request, ${state} next`).toEqual([]);
      await ended.harness.registry.settleLeaseRequest(request.id, await outcomeOf(ended, state));
      await flush();
      expect(ended.android.settles, `a request ${state}, before the 5-minute timer`).toHaveLength(
        1,
      );
    }

    const physical = await settlerRig();
    physical.ios.sources = [quick("seed", 2)];
    await physical.started();
    await open(physical, { ...virtual, physical: true });
    await physical.advance(5 * minute);
    expect(physical.ios.settles, "a request for a physical device does not count").toHaveLength(1);

    const android = await settlerRig();
    android.android.sources = [quick("pixel-seed", 1, pixel)];
    await android.started();
    await android.advance(4 * minute);
    await bootDevice(android);
    await open(android);
    await android.advance(minute);
    expect(android.android.settles, "an early settle waits for a request too").toEqual([]);

    const operator = await settlerRig();
    await operator.started();
    await open(operator);
    await expect(
      operator.settler.settle(iphoneSpec, { onProgress: () => undefined }),
    ).resolves.toMatchObject({ outcome: "settled" });

    const listing = await settlerRig();
    const listed = deferred<never[]>();
    listing.android.sources = [quick("pixel-seed", 1, pixel)];
    listing.android.listSources = () => listed.promise;
    await listing.started();
    await listing.advance(4 * minute);
    await bootDevice(listing);
    await listing.advance(minute);
    await open(listing);
    listed.resolve([]);
    delete listing.android.listSources;
    await flush();
    expect(listing.android.settles, "a request created while the listing was pending").toEqual([]);
    expect(reserved(listing), "no reservation held").toBe(0);

    const locked = await settlerRig();
    locked.android.sources = [quick("pixel-seed", 1, pixel)];
    await locked.started();
    await locked.advance(4 * minute);
    await bootDevice(locked);
    const gate = deferred<void>();
    const held = locked.decisions.run(async () => {
      await gate.promise;
      await open(locked);
    });
    await locked.advance(minute);
    gate.resolve();
    await held;
    await flush();
    expect(
      locked.android.settles,
      "a request created under the lock the settle waited for",
    ).toEqual([]);
    expect(reserved(locked), "no reservation held").toBe(0);
  });

  it("keeps an iOS quick seed waiting for the quiet rule and picks only among Android candidates while the worker is not quiet; when quiet, the most-leased seed goes first on either platform", async () => {
    const busy = await settlerRig();
    busy.ios.sources = [quick("ios-seed", 5)];
    busy.android.sources = [quick("pixel-seed", 1, pixel)];
    await busy.started();
    await busy.advance(4 * minute);
    await bootDevice(busy);
    await busy.advance(minute);
    expectSettled(busy, ["pixel-seed"], "a device booted a minute ago");

    const quiet = await settlerRig();
    quiet.ios.sources = [quick("ios-seed", 5)];
    quiet.android.sources = [quick("pixel-seed", 1, pixel)];
    quiet.ios.settleSeed = () => new Promise(() => undefined);
    await quiet.started();
    await quiet.advance(5 * minute);
    expectSettled(quiet, ["ios-seed"], "a quiet worker: the most leased first");
  });
});
