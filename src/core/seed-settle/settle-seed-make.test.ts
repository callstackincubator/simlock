import { describe, expect, it } from "vitest";

import { AVD_BACKEND, type VirtualSpec } from "../../driver-api/index.js";
import {
  deferred,
  flush,
  iphoneSpec,
  minute,
  quick,
  seedEvents,
  settlerRig,
  type SettlerRig,
} from "./test-rig.js";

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

  it("leaves a settle an operator asked for or waits for running", async () => {
    const ask = (rig: SettlerRig, spec = iphoneSpec) =>
      void rig.settler.settle(spec, { onProgress: () => undefined }).catch(() => undefined);
    const cases: readonly {
      readonly name: string;
      readonly stops: boolean;
      readonly operatorRuns?: boolean;
      /** why: the row asks the settler itself, mid-answer. */
      readonly asksItself?: boolean;
      readonly act: (rig: SettlerRig) => Promise<void> | void;
    }[] = [
      { name: "no operator's call: stopped", stops: true, act: () => undefined },
      {
        name: "an operator's settle",
        operatorRuns: true,
        stops: false,
        act: () => undefined,
      },
      { name: "a call for the same seed joined it", stops: false, act: (rig) => ask(rig) },
      {
        name: "a call for another kind waits behind it",
        stops: false,
        act: (rig) => ask(rig, { ...iphoneSpec, model: "iPhone 16" }),
      },
      {
        name: "the call arrives while the driver answers",
        asksItself: true,
        stops: false,
        act: async (rig) => {
          const answer = deferred<boolean>();
          rig.ios.needsSeedMake = () => answer.promise;
          rig.settler.leaseNeedsDevice(androidSpec);
          await flush();
          ask(rig);
          await flush();
          answer.resolve(true);
        },
      },
      {
        name: "the call arrived first and its listing has not ended",
        stops: false,
        act: async (rig) => {
          const listing = deferred<ReturnType<typeof quick>[]>();
          rig.ios.listSources = () => listing.promise;
          ask(rig);
          await flush();
        },
      },
    ];
    for (const row of cases) {
      const rig = await settlerRig();
      rig.ios.needsSeedMake = async () => true;
      rig.android.needsSeedMake = async () => true;
      rig.ios.sources = [quick("seed", 3)];
      rig.ios.ensureSeed = async () => ({ leases: 3, settled: false, sourceId: "seed" });
      rig.ios.settleSeed = (_id, signal) => abortable(signal);
      await rig.started();
      if (row.operatorRuns === true) ask(rig);
      else await rig.advance(5 * minute);
      await flush();
      expect(rig.ios.settles[0]?.signal.aborted, `${row.name}: running`).toBe(false);
      await row.act(rig);
      if (row.asksItself !== true) rig.settler.leaseNeedsDevice(androidSpec);
      await flush();
      expect(rig.ios.settles[0]?.signal.aborted, row.name).toBe(row.stops);
    }
  });
});
