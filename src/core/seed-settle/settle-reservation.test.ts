import { describe, expect, it, vi } from "vitest";

import { AVD_BACKEND } from "../../driver-api/index.js";

import {
  deferred,
  dryRemove,
  flush,
  iphoneSpec,
  minute,
  ownIos,
  quick,
  reserved,
  settledResult,
  settlerRig,
} from "./test-rig.js";

describe("seed settler: reservation and claim", () => {
  it("holds a creation reservation and a component claim for the whole run, on every exit, and one reservation across an operator's make and settle", async () => {
    const exits = {
      aborted: (rig: Awaited<ReturnType<typeof settlerRig>>) => {
        rig.ios.settleSeed = (_id, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        return () => rig.settler.stop();
      },
      settled: (rig: Awaited<ReturnType<typeof settlerRig>>) => {
        const end = deferred<ReturnType<typeof settledResult>>();
        rig.ios.settleSeed = () => end.promise;
        return async () => end.resolve(settledResult("seed"));
      },
      throws: (rig: Awaited<ReturnType<typeof settlerRig>>) => {
        const end = deferred<ReturnType<typeof settledResult>>();
        rig.ios.settleSeed = () => end.promise;
        return async () => end.reject(new Error("the simulator would not boot"));
      },
    };
    for (const [name, arrange] of Object.entries(exits)) {
      const rig = await settlerRig();
      await ownIos(rig);
      rig.ios.sources = [quick("seed", 3)];
      const end = arrange(rig);
      await rig.started();
      await rig.advance(5 * minute);
      expect(rig.ios.settles, `${name}: started`).toHaveLength(1);
      expect(reserved(rig), `${name}: a creation reservation is held`).toBe(1);
      await expect(
        dryRemove(rig),
        `${name}: the runtime cannot be removed meanwhile`,
      ).rejects.toMatchObject({
        name: "ComponentInUseError",
      });

      await end();
      await flush();
      expect(reserved(rig), `${name}: the reservation is released`).toBe(0);
      await expect(dryRemove(rig), `${name}: the claim is released`).resolves.toMatchObject({
        outcome: "would-remove",
      });
    }

    const operator = await settlerRig();
    const made = deferred<{ sourceId: string; settled: false; leases: number }>();
    const settling = deferred<ReturnType<typeof settledResult>>();
    operator.ios.ensureSeed = () => made.promise;
    operator.ios.settleSeed = () => settling.promise;
    await operator.started();
    const asked = operator.settler.settle(iphoneSpec, { onProgress: () => undefined });
    await flush();
    expect(operator.ios.ensures, "the make").toHaveLength(1);
    expect(reserved(operator), "held for the make").toBe(1);
    made.resolve({ leases: 0, settled: false, sourceId: "made" });
    await flush();
    expect(operator.ios.settles.map((call) => call.sourceId)).toEqual(["made"]);
    expect(reserved(operator), "one reservation across the make and the settle").toBe(1);
    settling.resolve(settledResult("made"));
    await expect(asked).resolves.toMatchObject({ outcome: "settled", sourceId: "made-settled" });
    expect(reserved(operator)).toBe(0);
  });

  it("holds the component claim of an Android seed settle on the avd backend, so the removal of its API level is refused meanwhile and allowed after", async () => {
    const rig = await settlerRig({ androidApi: "34" });
    await rig.harness.registry.recordComponent({
      installedAt: 1_000,
      platform: "android",
      receipt: { preinstalled: "34" },
      version: "34",
    });
    const end = deferred<ReturnType<typeof settledResult>>();
    rig.android.settleSeed = () => end.promise;
    rig.android.sources = [quick("seed", 3, { model: "Pixel 9", osVersion: "34" })];
    const dryRemoveAndroid = () =>
      rig.harness.installer.remove({
        dryRun: true,
        platform: "android",
        requesterId: "tok_admin",
        version: "34",
      });
    await expect(dryRemoveAndroid()).resolves.toMatchObject({ outcome: "would-remove" });

    await rig.started();
    await rig.advance(5 * minute);

    expect(rig.android.settles).toHaveLength(1);
    await expect(dryRemoveAndroid()).rejects.toMatchObject({ name: "ComponentInUseError" });
    // why: a settled seed leaves the listing, as the real driver's does; an early-settling driver would otherwise settle it again at once.
    rig.android.sources = [];
    end.resolve(settledResult("seed"));
    await flush();
    await expect(dryRemoveAndroid()).resolves.toMatchObject({ outcome: "would-remove" });
  });

  it("holds the component claim of an iOS seed settle on the simulator backend, so the removal of its runtime is refused meanwhile and allowed after", async () => {
    const rig = await settlerRig();
    await rig.harness.registry.recordComponent({
      installedAt: 1_000,
      platform: "ios",
      receipt: { preinstalled: "26.5" },
      version: "26.5",
    });
    const end = deferred<ReturnType<typeof settledResult>>();
    rig.ios.settleSeed = () => end.promise;
    rig.ios.sources = [quick("seed", 3, { model: "iPhone 16", osVersion: "26.5" })];
    const dryRemoveIos = () =>
      rig.harness.installer.remove({
        dryRun: true,
        platform: "ios",
        requesterId: "tok_admin",
        version: "26.5",
      });
    await expect(dryRemoveIos()).resolves.toMatchObject({ outcome: "would-remove" });

    await rig.started();
    await rig.advance(5 * minute);

    expect(rig.ios.settles).toHaveLength(1);
    await expect(dryRemoveIos()).rejects.toMatchObject({ name: "ComponentInUseError" });
    rig.ios.sources = [];
    end.resolve(settledResult("seed"));
    await flush();
    await expect(dryRemoveIos()).resolves.toMatchObject({ outcome: "would-remove" });
  });

  it.each([
    { call: "an Android call that names no image tag", imageTag: undefined, platform: "android" },
    { call: "an Android call naming the seed's tag", imageTag: "google_apis", platform: "android" },
    { call: "an iOS call", imageTag: undefined, platform: "ios" },
    {
      call: "an Android call that names no image tag, with seeds of two tags settled",
      imageTag: undefined,
      other: "google_apis_playstore",
      platform: "android",
    },
  ] as const)(
    "answers $call for a seed already settled at once: no making stage, no make and no creation reservation",
    async ({ imageTag, platform, ...row }) => {
      const rig = await settlerRig({ androidApi: "36" });
      const android = platform === "android";
      const kind = android
        ? ({ model: "Pixel 8", osVersion: "36", platform: "android" } as const)
        : ({ model: "iPhone 17", osVersion: "26.5", platform: "ios" } as const);
      const seedTag = android ? { imageTag: "google_apis" } : {};
      const driver = android ? rig.android : rig.ios;
      driver.sources = [
        quick("seed", 4, { ...kind, ...seedTag, settled: true, sizeBytes: 4_773_131_025 }),
        ...("other" in row
          ? [quick("other-seed", 2, { ...kind, imageTag: row.other, settled: true })]
          : []),
      ];
      // why: the image tag the driver picks for a call that names none.
      if (android) driver.defaultImageTag = "google_apis";
      // why: the driver's own answer for the seed it would choose, as the Android driver picks google_apis for a call naming no tag.
      driver.ensureSeed = async () => ({
        ...seedTag,
        leases: 4,
        settled: true,
        sizeBytes: 4_773_131_025,
        sourceId: "seed",
      });
      const reserve = vi.spyOn(rig.capacity, "tryReserveProvisioning");
      await rig.started();
      const stages: unknown[] = [];

      const answer = rig.settler.settle(
        {
          ...kind,
          physical: false,
          ...(android ? { backend: AVD_BACKEND } : {}),
          ...(imageTag === undefined ? {} : { imageTag }),
        },
        { onProgress: (progress) => stages.push(progress) },
      );
      await flush();

      await expect(answer).resolves.toMatchObject({
        outcome: "already-settled",
        sizeBytes: 4_773_131_025,
        sourceId: "seed",
        ...seedTag,
      });
      expect(stages, "no stage: the seed is neither made nor waited for").toEqual([]);
      expect(driver.ensures, "no make").toEqual([]);
      expect(
        reserve,
        "an already settled seed takes no creation reservation",
      ).not.toHaveBeenCalled();
    },
  );
});
