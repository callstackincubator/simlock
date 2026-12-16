import { describe, expect, it, vi } from "vitest";

import {
  bootDevice,
  deferred,
  expectSettled,
  flush,
  iphoneSpec,
  minute,
  quick,
  seedEvents,
  settledResult,
  settlerRig,
} from "./test-rig.js";

const pixel = { model: "Pixel 9", osVersion: "36" };

describe("seed settler: told it is drained", () => {
  it("starts no background settle and lists no seeds for a check while drained, and an operator's call goes on; undrained, a settle starts with no clock advance", async () => {
    const quiet = await settlerRig();
    quiet.ios.sources = [quick("ios-seed", 3)];
    quiet.settler.setDrained(true);
    await quiet.started();
    await quiet.advance(5 * minute);
    await quiet.advance(5 * minute);
    expectSettled(quiet, [], "a quiet worker, drained");
    expect(
      { android: quiet.android.listCalls, ios: quiet.ios.listCalls },
      "a check that waits for the drain lists no seeds",
    ).toEqual({ android: 0, ios: 0 });

    const operator = await settlerRig();
    operator.settler.setDrained(true);
    await operator.started();
    await expect(
      operator.settler.settle(iphoneSpec, { onProgress: () => undefined }),
      "an operator's settle on a drained worker",
    ).resolves.toMatchObject({ outcome: "settled" });
    expect(operator.ios.ensures).toHaveLength(1);

    quiet.settler.setDrained(true);
    quiet.settler.setDrained(false);
    await flush();
    expectSettled(quiet, ["ios-seed"], "undrained, at once");

    const busy = await settlerRig();
    busy.android.sources = [quick("pixel-seed", 1, pixel)];
    await busy.started();
    await busy.advance(4 * minute);
    await bootDevice(busy);
    busy.settler.setDrained(true);
    await busy.advance(minute);
    expectSettled(busy, [], "an Android seed beside a device that booted a minute ago, drained");
    busy.settler.setDrained(false);
    await flush();
    expectSettled(busy, ["pixel-seed"], "undrained, the early settle");
  });

  it("lets a background settle that runs at the drain end settled and starts no second one", async () => {
    const rig = await settlerRig();
    const seen = seedEvents(rig);
    const end = deferred<ReturnType<typeof settledResult>>();
    rig.ios.sources = [quick("first", 3), quick("second", 2)];
    rig.ios.settleSeed = (sourceId) => {
      rig.ios.sources = rig.ios.sources.filter((source) => source.id !== sourceId);
      return end.promise;
    };
    await rig.started();
    await rig.advance(5 * minute);
    expectSettled(rig, ["first"], "the settle running at the drain");
    rig.settler.setDrained(true);
    end.resolve(settledResult("first"));
    await flush();
    await rig.advance(5 * minute);
    expectSettled(rig, ["first"], "no second settle");
    expect(
      seen.map(({ event, payload }) => ({
        event,
        outcome: (payload as { outcome?: string }).outcome,
      })),
    ).toEqual([
      { event: "seed.settle-started", outcome: undefined },
      { event: "seed.settle-ended", outcome: "settled" },
    ]);
  });

  it("starts no settle when the drain lands while a check lists seeds or while a chosen background settle waits for the lock", async () => {
    const listing = await settlerRig();
    const listed = deferred<readonly ReturnType<typeof quick>[]>();
    listing.ios.sources = [quick("seed", 3)];
    listing.ios.listSources = () => listed.promise;
    await listing.started();
    await listing.advance(5 * minute);
    listing.settler.setDrained(true);
    listed.resolve([quick("seed", 3)]);
    await flush();
    expectSettled(listing, [], "the drain landed during the listing");

    const locked = await settlerRig();
    locked.ios.sources = [quick("seed", 3)];
    await locked.started();
    const claims = vi.spyOn(locked.harness.installer, "claimProvision");
    const gate = deferred<void>();
    const held = locked.decisions.run(() => gate.promise);
    await locked.advance(5 * minute);
    locked.settler.setDrained(true);
    gate.resolve();
    await held;
    await flush();
    expectSettled(locked, [], "the drain landed while the settle waited for the lock");
    expect(claims, "no component claim").not.toHaveBeenCalled();
  });
});
