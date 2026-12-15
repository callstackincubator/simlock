import { describe, expect, it } from "vitest";

import { type DriverSource } from "../../driver-api/index.js";
import { NukeService } from "../nuke-service.js";
import {
  deferred,
  expectSettled,
  flush,
  iphoneSpec,
  minute,
  quick,
  reserved,
  settledResult,
  settlerRig,
  type SettlerRig,
} from "./test-rig.js";

/** why: a nuke whose lease and acquisition steps are fakes and whose seeds are the rig's iOS sources. */
function nukeOf(rig: SettlerRig, order: string[]) {
  const held = deferred<void>();
  return {
    finish: () => held.resolve(),
    service: new NukeService({
      acquisition: {
        beginMaintenance: async () => void order.push("nuke began"),
        endMaintenance: async () => {
          await held.promise;
          order.push("nuke ended");
        },
      },
      baselines: { removeAll: async () => ({ names: [] }) },
      devices: { destroy: async () => undefined, shutdown: async () => undefined },
      drivers: [
        {
          destroySource: async (sourceId) => {
            order.push(`seed ${sourceId} deleted`);
            rig.ios.sources = rig.ios.sources.filter((source) => source.id !== sourceId);
          },
          listSources: async () => rig.ios.sources,
          platform: "ios",
        },
      ],
      leases: {
        beginMaintenance: async () => undefined,
        endMaintenance: async () => undefined,
        releaseAllDuringMaintenance: async () => [],
      },
      registry: { snapshot: { leases: [], virtualDevices: [] } },
      seedSettler: rig.settler,
      warmPool: { forget: () => undefined },
    }),
  };
}

/** why: a nuke scoped to one platform, with a seed of each platform the drivers would delete. */
function scopedNukeOf(rig: SettlerRig, order: string[]) {
  const driverOf = (platform: "ios" | "android") => ({
    destroySource: async (sourceId: string) =>
      void order.push(`${platform} seed ${sourceId} deleted`),
    listSources: async () => (platform === "ios" ? rig.ios.sources : rig.android.sources),
    platform,
  });
  return new NukeService({
    acquisition: {
      beginMaintenance: async () => void order.push("nuke began"),
      endMaintenance: async () => void order.push("nuke ended"),
    },
    baselines: { removeAll: async () => ({ names: [] }) },
    devices: { destroy: async () => undefined, shutdown: async () => undefined },
    drivers: [driverOf("ios"), driverOf("android")],
    leases: {
      beginMaintenance: async () => undefined,
      endMaintenance: async () => undefined,
      releaseAllDuringMaintenance: async () => [],
    },
    registry: { snapshot: { leases: [], virtualDevices: [] } },
    seedSettler: rig.settler,
    warmPool: { forget: () => undefined },
  });
}

describe("seed settler: nuke", () => {
  it("a nuke scoped to one platform leaves the other platform's running settle running, holding its reservation, and does not wait for it; a nuke of the settle's platform aborts it", async () => {
    const rig = await settlerRig();
    rig.ios.sources = [quick("seed", 3)];
    rig.android.sources = [
      quick("pixel-seed", 2, { model: "pixel_9", osVersion: "35", settled: true }),
    ];
    const end = deferred<ReturnType<typeof settledResult>>();
    rig.ios.settleSeed = (_id, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        void end.promise.then(resolve);
      });
    await rig.started();
    await rig.advance(5 * minute);
    expect(
      rig.ios.settles.map((call) => call.sourceId),
      "an iOS settle is running",
    ).toEqual(["seed"]);
    expect(reserved(rig), "the iOS settle holds one reservation").toBe(1);

    const order: string[] = [];
    let nukeDone = false;
    const nuked = scopedNukeOf(rig, order)
      .nuke(true, "android")
      .then((report) => {
        nukeDone = true;
        return report;
      });
    await flush();
    expect(rig.ios.settles[0]?.signal.aborted, "nuke --platform android aborts no iOS settle").toBe(
      false,
    );
    expect(nukeDone, "nuke --platform android does not wait for the iOS settle").toBe(true);
    expect(order, "nuke --platform android deletes the Android seed only").toEqual([
      "nuke began",
      "android seed pixel-seed deleted",
      "nuke ended",
    ]);
    expect(reserved(rig), "the iOS settle keeps its reservation").toBe(1);
    await nuked;

    end.resolve(settledResult("seed"));
    await flush();
    expect(reserved(rig), "the iOS settle ends and gives its reservation back").toBe(0);

    const same = await settlerRig();
    same.ios.sources = [quick("seed", 3)];
    same.ios.settleSeed = (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    await same.started();
    await same.advance(5 * minute);
    const iosOrder: string[] = [];
    await scopedNukeOf(same, iosOrder).nuke(true, "ios");
    expect(same.ios.settles[0]?.signal.reason, "nuke --platform ios aborts the iOS settle").toBe(
      "nuke",
    );
    expect(iosOrder, "nuke --platform ios deletes the iOS seed only").toEqual([
      "nuke began",
      "ios seed seed deleted",
      "nuke ended",
    ]);
  });

  it("is held by a nuke: a running settle is aborted and awaited before nuke deletes seeds, none starts during it, and checks resume after it, and none starts for a check that was under way when it began", async () => {
    const rig = await settlerRig();
    rig.ios.sources = [quick("seed", 3)];
    const order: string[] = [];
    const returned = deferred<void>();
    rig.ios.settleSeed = (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            order.push("settle aborted");
            void returned.promise.then(() => {
              order.push("settle returned");
              reject(signal.reason);
            });
          },
          { once: true },
        );
      });
    await rig.started();
    await rig.advance(5 * minute);
    expect(rig.ios.settles, "a settle is running").toHaveLength(1);

    const nuke = nukeOf(rig, order);
    const nuked = nuke.service.nuke(true);
    await flush();
    expect(order, "the nuke waits for the settle").toEqual(["settle aborted"]);
    returned.resolve();
    await flush();
    expect(order, "the settle ended before the nuke began").toEqual([
      "settle aborted",
      "settle returned",
      "nuke began",
      "seed seed deleted",
    ]);
    expect(rig.ios.sources, "no seed is left or made after the nuke deleted them").toEqual([]);
    expect(
      rig.wakes.count,
      "the aborted settle's end wakes no waiting lease while the nuke holds",
    ).toBe(0);

    rig.ios.sources = [quick("another", 4)];
    rig.ios.settleSeed = async (sourceId) => settledResult(sourceId);
    await rig.advance(10 * minute);
    expectSettled(rig, ["seed"], "no settle starts while the nuke holds the settler");
    const asked = rig.settler.settle(iphoneSpec, { onProgress: () => undefined });
    rig.ios.ensureSeed = async () => ({ leases: 4, settled: false, sourceId: "another" });
    await flush();
    expectSettled(rig, ["seed"], "an operator's call waits");

    nuke.finish();
    await nuked;
    await flush();
    expect(rig.wakes.count, "the wake comes when the nuke ends").toBeGreaterThan(0);
    await expect(asked, "then the operator's call goes on").resolves.toMatchObject({
      outcome: "settled",
      sourceId: "another-settled",
    });
    expectSettled(rig, ["seed", "another"], "checks resume");

    const racing = await settlerRig();
    const listing = deferred<DriverSource[]>();
    racing.ios.listSources = () => listing.promise;
    await racing.started();
    await racing.advance(5 * minute);
    const raced = nukeOf(racing, []);
    const racedNuke = raced.service.nuke(false);
    await flush();
    listing.resolve([quick("seed", 3)]);
    await flush();
    expectSettled(racing, [], "a nuke began while the check listed seeds");
    raced.finish();
    await racedNuke;

    for (const outcome of ["the work ends", "the work throws"] as const) {
      const held = await settlerRig();
      held.ios.sources = [quick("seed", 3)];
      held.ios.settleSeed = (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      await held.started();
      await held.advance(5 * minute);
      const work = deferred<void>();
      const holding = held.settler.holdWhile(() => work.promise, "ios").catch(() => "work failed");
      await flush();
      expect(held.wakes.count, `${outcome}: no wake while the hold is on`).toBe(0);
      if (outcome === "the work ends") work.resolve();
      else work.reject(new Error("nuke failed"));
      await holding;
      expect(held.wakes.count, `${outcome}: one wake when the hold ends`).toBe(1);
    }

    const other = await settlerRig();
    other.ios.sources = [quick("seed", 3)];
    const end = deferred<ReturnType<typeof settledResult>>();
    other.ios.settleSeed = () => end.promise;
    await other.started();
    await other.advance(5 * minute);
    const work = deferred<void>();
    const holding = other.settler.holdWhile(() => work.promise, "android");
    await flush();
    end.resolve(settledResult("seed"));
    await flush();
    expect(
      other.wakes.count,
      "a settle of the other platform ends under the hold: no wake yet",
    ).toBe(0);
    work.resolve();
    await holding;
    expect(other.wakes.count, "the wake comes when the hold ends").toBe(1);

    const idle = await settlerRig();
    const quiet: string[] = [];
    const none = nukeOf(idle, quiet);
    none.finish();
    await none.service.nuke(false);
    expect(quiet, "a nuke with none running").toEqual(["nuke began", "nuke ended"]);
  });
});
