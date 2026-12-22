import { describe, expect, it, vi } from "vitest";

import { businessEvent } from "../../test-support/events.js";
import type { SeedSettleProgress } from "./types.js";
import {
  expectSettled,
  flush,
  iphoneSpec,
  leaseReservation,
  minute,
  newDevicesPaused,
  none,
  quick,
  settlerRig,
  THRESHOLD,
  warmingPaused,
} from "./test-rig.js";

describe("seed settler: which seed it settles and when", () => {
  it("settles the most-leased quick seed in the background when the worker is quiet", async () => {
    const order = await settlerRig();
    order.ios.sources = [quick("few", 2), quick("many", 5), quick("also-many", 5)];
    await order.started();
    await order.advance(5 * minute);
    expectSettled(order, ["many"], "the most leased");
    const skipped = await settlerRig();
    skipped.ios.sources = [
      quick("unused", 0),
      quick("settled", 4, { settled: true }),
      quick("stale", 4, { staleReason: "the runtime changed" }),
      quick("orphan", 4, { orphan: true }),
      { ...quick("baseline", 4), kind: "baseline" },
      quick("real", 1),
    ];
    await skipped.started();
    await skipped.advance(5 * minute);
    expectSettled(skipped, ["real"], "only the quick seed a lease used");
    const unused = await settlerRig();
    unused.ios.sources = [quick("unused", 0)];
    await unused.started();
    await unused.advance(5 * minute);
    expectSettled(unused, [], "a quick seed no lease used");
    const noVerb = await settlerRig({ androidWithoutVerb: true });
    noVerb.android.sources = [quick("android-seed", 9)];
    await noVerb.started();
    await noVerb.advance(5 * minute);
    expectSettled(noVerb, [], "no verb");
    expect(noVerb.android.listCalls).toBe(0);
  });

  it("settles only when no boot is under way, none ended in the last minute, memory pressure is none and disk is at the threshold", async () => {
    const boot = await settlerRig();
    boot.ios.sources = [quick("seed", 3)];
    await boot.started();
    const reservation = leaseReservation(boot);
    await boot.advance(5 * minute);
    expectSettled(boot, [], "a reservation under way");
    reservation.release();
    await boot.advance(minute - 1_000);
    expectSettled(boot, [], "released 59 s ago");
    await boot.advance(1_000);
    expectSettled(boot, ["seed"], "released a minute ago, before the next 5-minute check");
    const booting = await settlerRig();
    booting.ios.sources = [quick("seed", 3)];
    await booting.started();
    const starting = booting.capacity.tryReserveBoot(
      { id: "d1", mode: "full", platform: "ios", state: "shutdown" },
      [],
    );
    if (!starting.ok) throw new Error("the test's boot reservation was refused");
    await booting.advance(5 * minute);
    expectSettled(booting, [], "a boot under way");
    starting.reservation.release();
    await booting.advance(minute);
    expectSettled(booting, ["seed"], "the boot ended a minute ago");
    const pressure = await settlerRig({ pressure: warmingPaused });
    pressure.ios.sources = [quick("seed", 3)];
    await pressure.started();
    await pressure.advance(5 * minute);
    pressure.pressure.reading(newDevicesPaused);
    await flush();
    expectSettled(pressure, [], "warming-paused and new-devices-paused");
    pressure.pressure.reading(none);
    await flush();
    expectSettled(pressure, ["seed"], "pressure back to none");
    const disk = await settlerRig({ freeBytes: THRESHOLD - 1 });
    disk.ios.sources = [quick("seed", 3)];
    await disk.started();
    await disk.advance(5 * minute);
    expectSettled(disk, [], "one byte under");
    expect(disk.ios.listCalls, "a shut gate lists nothing").toBe(0);
    disk.disk.freeBytes = THRESHOLD;
    await disk.advance(5 * minute);
    expectSettled(disk, ["seed"], "at the threshold");
  });

  it("waits 5 minutes after a device it saw boot while that device exists, and a minute once it is deleted, waking for it by itself", async () => {
    const rig = async (booted: "before-start" | "after-start") => {
      const settler = await settlerRig();
      settler.ios.sources = [quick("seed", 3)];
      const { registry } = settler.harness;
      const boot = async () => {
        const driverDeviceId = `phone-${String(registry.snapshot.devices.length)}`;
        const device = await registry.registerDevice({
          driverData: { fakeDeviceId: driverDeviceId },
          driverDeviceId,
          provisionDuration: 0,
          spec: { model: "iPhone 17", osVersion: "26.5", physical: false, platform: "ios" },
        });
        await registry.transitionDevice(
          device.id,
          "ready",
          businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
        );
        return device.id;
      };
      const early = booted === "before-start" ? await boot() : undefined;
      await settler.started();
      return { boot, early, registry, settler };
    };

    const held = await rig("after-start");
    await held.settler.advance(minute);
    await held.boot();
    await held.settler.advance(5 * minute - 1_000);
    expectSettled(held.settler, [], "a device that booted 4 min 59 s ago is still there");
    await held.settler.advance(1_000);
    expectSettled(held.settler, ["seed"], "5 min after its boot");

    const released = await rig("after-start");
    await released.settler.advance(minute);
    const gone = await released.boot();
    await released.settler.advance(minute);
    await released.registry.markDeviceMissing(gone, "lease-engine");
    await flush();
    await released.settler.advance(minute - 1_000);
    expectSettled(released.settler, [], "deleted 59 s ago");
    await released.settler.advance(1_000);
    expectSettled(
      released.settler,
      ["seed"],
      "a minute after the delete, before the 5-minute check",
    );

    const present = await rig("before-start");
    await present.settler.advance(minute);
    await present.registry.markDeviceMissing(await present.boot(), "lease-engine");
    await flush();
    await present.settler.advance(minute);
    expectSettled(
      present.settler,
      ["seed"],
      "a device present when the settler started does not hold it, though it still exists",
    );
    expect(
      present.registry.snapshot.virtualDevices.find(({ id }) => id === present.early)?.state,
      "the device present at start",
    ).toBe("ready");
  });

  it("goes on checking after a refused reservation and after a listSources that throws or never answers", async () => {
    const refused = await settlerRig();
    refused.ios.sources = [quick("seed", 3)];
    const reserve = vi
      .spyOn(refused.capacity, "tryReserveProvisioning")
      .mockReturnValueOnce({ ok: false, reason: "ram-budget" });
    await refused.started();
    await refused.advance(5 * minute);
    expectSettled(refused, [], "the reservation was refused");
    expect(reserve).toHaveBeenCalledTimes(1);
    await refused.advance(5 * minute);
    expectSettled(refused, ["seed"], "the next check");

    const asked = await settlerRig();
    const told: SeedSettleProgress[] = [];
    asked.ios.sources = [quick("seed", 3)];
    const refusing = vi
      .spyOn(asked.capacity, "tryReserveProvisioning")
      .mockReturnValue({ ok: false, reason: "ram-budget" });
    await asked.started();
    const answer = asked.settler.settle(iphoneSpec, { onProgress: (next) => told.push(next) });
    await flush();
    for (let check = 0; check < 3; check += 1) await asked.advance(5 * minute);
    expect(refusing, "the reservation is tried again at every check").toHaveBeenCalledTimes(4);
    expect(told, "a capacity wait is told once, not at every check").toEqual([
      { reason: "capacity", stage: "waiting" },
    ]);
    refusing.mockRestore();
    await asked.advance(5 * minute);
    await expect(answer).resolves.toMatchObject({ outcome: "settled" });

    const throws = await settlerRig();
    throws.ios.sources = [quick("seed", 3)];
    throws.ios.listSources = async () => {
      throw new Error("simctl is gone");
    };
    await throws.started();
    await throws.advance(5 * minute);
    expect(
      throws.logs().map(({ level, fields }) => ({ level, fields: JSON.stringify(fields) })),
      "the failure is logged",
    ).toContainEqual({ fields: expect.stringContaining("simctl is gone"), level: "warn" });
    delete throws.ios.listSources;
    await throws.advance(5 * minute);
    expectSettled(throws, ["seed"], "the next check");

    const hangs = await settlerRig();
    hangs.ios.sources = [quick("seed", 3)];
    hangs.ios.listSources = () => new Promise(() => undefined);
    await hangs.started();
    await hangs.advance(5 * minute);
    await hangs.advance(minute - 1);
    expect(hangs.logs(), "a read under 60 s is still waited for").toEqual([]);
    await hangs.advance(1);
    expect(hangs.logs().map(({ level }) => level)).toEqual(["warn"]);
    delete hangs.ios.listSources;
    await hangs.advance(5 * minute);
    expectSettled(hangs, ["seed"], "the next check");
  });

  it("lists each driver's seeds once every 5 minutes on a quiet worker with no seed to settle, though memory is read every 15 seconds", async () => {
    const rig = await settlerRig();
    rig.ios.sources = [quick("iphone-seed", 3, { settled: true })];
    rig.android.sources = [quick("pixel-seed", 3, { settled: true })];
    await rig.started();
    const listingsAfterEachReading: { android: number; ios: number }[] = [];
    for (let reading = 0; reading < 40; reading += 1) {
      await rig.advance(15_000);
      rig.pressure.reading(none);
      await flush();
      listingsAfterEachReading.push({ android: rig.android.listCalls, ios: rig.ios.listCalls });
    }
    // why: the first listing comes at the first reading, so the reading at 300 s (285 s on) must not list and the one at 315 s (300 s on) must.
    expect(listingsAfterEachReading).toEqual([
      ...Array.from({ length: 20 }, () => ({ android: 1, ios: 1 })),
      ...Array.from({ length: 20 }, () => ({ android: 2, ios: 2 })),
    ]);
  });

  it("lists again when a settle of a kept seed ends because the seed is gone, before the 5 minutes are over", async () => {
    const rig = await settlerRig();
    rig.ios.sources = [quick("iphone-seed", 3)];
    rig.ios.settleSeed = async () => {
      rig.ios.sources = [quick("other-seed", 2)];
      throw new Error("the seed is gone");
    };
    await rig.started();
    await rig.advance(5 * minute);
    expect(
      rig.ios.settles.map((call) => call.sourceId),
      "the kept seed is tried",
    ).toEqual(["iphone-seed"]);
    const listed = rig.ios.listCalls;
    await rig.advance(minute);
    rig.pressure.reading(none);
    await flush();
    expect(rig.ios.listCalls - listed, "a reading a minute later, 1 minute into the 5").toBe(1);
  });
});
