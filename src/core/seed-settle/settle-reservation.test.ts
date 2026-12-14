import { describe, expect, it } from "vitest";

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
});
