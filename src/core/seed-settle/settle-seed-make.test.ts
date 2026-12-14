import { describe, expect, it } from "vitest";

import { AVD_BACKEND, type VirtualSpec } from "../../driver-api/index.js";
import {
  deferred,
  bootDevice,
  flush,
  iphoneSpec,
  minute,
  quick,
  reserved,
  seedEvents,
  settledResult,
  expectSettled,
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
      let returned = false;
      const askedBeforeReturn: boolean[] = [];
      const answering = async () => {
        askedBeforeReturn.push(!returned);
        return answer;
      };
      rig.ios.needsSeedMake = answering;
      rig.android.needsSeedMake = answering;
      if (!("idle" in row)) rig.ios.sources = [quick("seed", 3)];
      rig.ios.settleSeed = (_id, signal) => abortable(signal);
      await rig.started();
      await rig.advance(5 * minute);
      rig.settler.leaseNeedsDevice(row.spec);
      returned = true;
      await flush();
      expect(
        askedBeforeReturn,
        `${row.name}: the driver is asked after the call returned`,
      ).not.toContain(true);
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
          rig.settler.leaseNeedsDevice(iphoneSpec);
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

  it("keeps the quick seed of a settle it stopped and settles it again, with no warning, no failure delay and no reservation, asks the driver once per kind and settle, and goes on with a settle when the answer fails or takes 60 s", async () => {
    const stopped = await settlerRig();
    const events = seedEvents(stopped);
    stopped.ios.sources = [quick("seed", 3)];
    stopped.ios.needsSeedMake = async () => true;
    stopped.ios.settleSeed = (_id, signal) => abortable(signal);
    await stopped.started();
    await stopped.advance(5 * minute);
    stopped.settler.leaseNeedsDevice(iphoneSpec);
    await flush();
    expect(events.at(-1), "the end").toMatchObject({
      event: "seed.settle-ended",
      payload: { outcome: "aborted", reason: "seed-make" },
    });
    expect(reserved(stopped), "the reservation is released").toBe(0);
    expect(stopped.logs(), "an abort is no failure: no warning").toEqual([]);
    stopped.ios.settleSeed = async (sourceId) => settledResult(sourceId);
    await stopped.advance(5 * minute);
    expectSettled(stopped, ["seed", "seed"], "chosen again at the next check, with no delay");

    const saving = await settlerRig();
    const savingEvents = seedEvents(saving);
    saving.ios.sources = [quick("seed", 3)];
    saving.ios.needsSeedMake = async () => true;
    saving.ios.settleSeed = async (sourceId, signal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return settledResult(sourceId);
    };
    await saving.started();
    await saving.advance(5 * minute);
    saving.settler.leaseNeedsDevice(iphoneSpec);
    await flush();
    expect(
      savingEvents.at(-1)?.payload,
      "a save that finishes after the abort ends settled",
    ).toMatchObject({
      outcome: "settled",
    });

    const ending = await settlerRig();
    const answer = deferred<boolean>();
    ending.android.sources = [
      quick("pixel-seed", 3, { model: "Pixel 9", osVersion: "36" }),
      quick("other-seed", 2, { model: "Pixel 8", osVersion: "36" }),
    ];
    ending.android.needsSeedMake = () => answer.promise;
    const firstEnds = deferred<void>();
    let first = true;
    ending.android.settleSeed = async (sourceId, signal) => {
      if (!first) return abortable(signal);
      first = false;
      await firstEnds.promise;
      ending.android.sources = ending.android.sources.filter((source) => source.id !== sourceId);
      return settledResult(sourceId);
    };
    await ending.started();
    await ending.advance(4 * minute);
    await bootDevice(ending);
    await ending.advance(minute);
    ending.settler.leaseNeedsDevice(androidSpec);
    firstEnds.resolve();
    await flush();
    answer.resolve(true);
    await flush();
    expect(
      ending.android.settles.map((call) => call.signal.aborted),
      "the settle that ended is not aborted, nor the next one",
    ).toEqual([false, false]);

    const once = await settlerRig();
    const questions = deferred<boolean>();
    once.ios.sources = [quick("seed", 3)];
    once.ios.needsSeedMake = () => questions.promise;
    once.ios.settleSeed = (_id, signal) => abortable(signal);
    await once.started();
    await once.advance(5 * minute);
    once.settler.leaseNeedsDevice(iphoneSpec);
    once.settler.leaseNeedsDevice(iphoneSpec);
    await flush();
    expect(once.ios.asked, "asked once for the kind").toHaveLength(1);
    once.settler.leaseNeedsDevice({ ...iphoneSpec, model: "iPhone 16" });
    await flush();
    expect(once.ios.asked, "another kind is asked too").toHaveLength(2);
    once.settler.leaseNeedsDevice(androidSpec);
    once.settler.leaseNeedsDevice({ ...androidSpec, backend: "redroid" });
    await flush();
    expect(
      once.android.asked.map((asked) => asked.backend),
      "another backend of the same model and version is another kind",
    ).toEqual([AVD_BACKEND, "redroid"]);

    for (const failure of ["fails", "hangs"] as const) {
      const rig = await settlerRig();
      rig.ios.sources = [quick("seed", 3)];
      rig.ios.needsSeedMake = () =>
        failure === "fails"
          ? Promise.reject(new Error("simctl is gone"))
          : new Promise(() => undefined);
      rig.ios.settleSeed = (_id, signal) => abortable(signal);
      await rig.started();
      await rig.advance(5 * minute);
      rig.settler.leaseNeedsDevice(iphoneSpec);
      await rig.advance(minute - 1);
      expect(
        rig.logs(),
        `${failure}: ${failure === "hangs" ? "under 60 s is still waited for" : "warned at once"}`,
      ).toHaveLength(failure === "fails" ? 1 : 0);
      await rig.advance(1);
      expect(
        rig.logs().map(({ level, message }) => ({ level, message })),
        failure,
      ).toEqual([{ level: "warn", message: "could not tell whether a lease makes a new seed" }]);
      expect(rig.ios.settles[0]?.signal.aborted, `${failure}: the settle goes on`).toBe(false);
      rig.ios.needsSeedMake = async () => true;
      rig.settler.leaseNeedsDevice(iphoneSpec);
      await flush();
      expect(rig.ios.settles[0]?.signal.aborted, `${failure}: asked again`).toBe(true);
    }
  });
});
