import { describe, expect, it, vi } from "vitest";

import {
  bootDevice,
  deferred,
  flush,
  leaseReservation,
  minute,
  none,
  quick,
  seedEvents,
  settledResult,
  settlerRig,
} from "./test-rig.js";

const pixel = { model: "Pixel 9", osVersion: "36" };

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
});
