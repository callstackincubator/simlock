import { describe, expect, it } from "vitest";

import { AVD_BACKEND, type VirtualSpec } from "../../driver-api/index.js";
import { flush, iphoneSpec, quick, seedEvents, settlerRig, minute } from "./test-rig.js";

const androidSpec: VirtualSpec = {
  backend: AVD_BACKEND,
  model: "Pixel 9",
  osVersion: "36",
  physical: false,
  platform: "android",
};

const abortable = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe("seed settler: a lease that needs a new device", () => {
  it("aborts a running background settle with the reason seed-make when the lease's driver says it would make a seed, and lets it go on otherwise", async () => {
    const cases = [
      { name: "yes, the other platform's driver", spec: androidSpec, aborted: true, asked: 1 },
      { name: "yes, the settle's own driver", spec: iphoneSpec, aborted: true, asked: 1 },
      { name: "no", spec: iphoneSpec, answer: false, aborted: false, asked: 1 },
      {
        name: "a spec with a baseline: not asked",
        spec: { ...iphoneSpec, baseline: { name: "base", version: 1 } },
        aborted: false,
        asked: 0,
      },
      {
        name: "a driver without the verb",
        spec: androidSpec,
        withoutVerb: true,
        aborted: false,
        asked: 0,
      },
      {
        name: "no settle running: not asked",
        spec: iphoneSpec,
        idle: true,
        aborted: false,
        asked: 0,
      },
    ] as const;
    for (const row of cases) {
      const rig = await settlerRig({
        androidWithoutNeedsVerb: "withoutVerb" in row,
      });
      const events = seedEvents(rig);
      const answer = "answer" in row ? row.answer : true;
      rig.ios.needsSeedMake = async () => answer;
      rig.android.needsSeedMake = async () => answer;
      if (!("idle" in row)) rig.ios.sources = [quick("seed", 3)];
      rig.ios.settleSeed = (_id, signal) => abortable(signal);
      await rig.started();
      await rig.advance(5 * minute);
      rig.settler.leaseNeedsDevice(row.spec);
      await flush();
      expect(rig.ios.settles[0]?.signal.aborted ?? false, row.name).toBe(row.aborted);
      expect([...rig.ios.asked, ...rig.android.asked].length, `${row.name}: asked`).toBe(row.asked);
      const ended = events.filter((event) => event.event === "seed.settle-ended");
      expect(ended, `${row.name}: the end`).toMatchObject(
        row.aborted ? [{ payload: { outcome: "aborted", reason: "seed-make" } }] : [],
      );
    }
  });
});
