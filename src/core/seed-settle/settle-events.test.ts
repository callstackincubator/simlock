import { describe, expect, it } from "vitest";

import {
  deferred,
  flush,
  iphoneSpec,
  minute,
  newDevicesPaused,
  quick,
  seedEvents,
  settledResult,
  settlerRig,
  type SettlerRig,
} from "./test-rig.js";

const kind = { model: "iPhone 17", osVersion: "26.5", platform: "ios" } as const;

const abortable = (signal: AbortSignal) =>
  new Promise<ReturnType<typeof settledResult>>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe("seed settler: events", () => {
  it("reports the Android seed's imageTag in both operator settle events when the request omits it", async () => {
    const cases = [
      { imageTag: "google_apis", outcome: "settled" },
      { imageTag: "google_apis_playstore", outcome: "failed" },
    ] as const;
    for (const { imageTag, outcome } of cases) {
      const rig = await settlerRig({ androidApi: "36" });
      const seen = seedEvents(rig);
      const kind = { model: "Pixel 9", osVersion: "36", platform: "android" } as const;
      const seed = { ...quick("seed", 7, kind), imageTag };
      rig.android.sources = [seed];
      rig.android.ensureSeed = async () => ({
        imageTag: seed.imageTag,
        leases: seed.leases ?? 0,
        settled: false,
        sourceId: seed.id,
      });
      if (outcome === "failed") {
        rig.android.settleSeed = async () => {
          throw new Error("the emulator would not boot");
        };
      }

      await rig.started();
      const settle = rig.settler.settle(
        { ...kind, physical: false },
        { onProgress: () => undefined },
      );
      if (outcome === "failed") {
        await expect(settle).rejects.toMatchObject({ name: "SeedSettleFailedError" });
      } else {
        await settle;
      }

      const identity = { ...kind, imageTag, sourceId: "seed" };
      expect(seen, outcome).toMatchObject([
        {
          event: "seed.settle-started",
          payload: { ...identity, leases: 7, trigger: "operator" },
        },
        {
          event: "seed.settle-ended",
          payload: { ...identity, outcome },
        },
      ]);
    }
  });

  it("emits seed.settle-started when the driver is called and seed.settle-ended with the outcome for a settle, a cap, a failure, an abort and an operator's settle, and none for a kind already settled", async () => {
    const ended = async (
      arrange: (
        rig: SettlerRig,
        end: ReturnType<typeof deferred<ReturnType<typeof settledResult>>>,
      ) => void,
      finish: (
        rig: SettlerRig,
        end: ReturnType<typeof deferred<ReturnType<typeof settledResult>>>,
      ) => Promise<void>,
    ) => {
      const rig = await settlerRig();
      const seen = seedEvents(rig);
      const end = deferred<ReturnType<typeof settledResult>>();
      rig.ios.sources = [{ ...quick("seed", 3), imageTag: "default" }];
      rig.ios.settleSeed = () => end.promise;
      arrange(rig, end);
      await rig.started();
      await rig.advance(5 * minute);
      const startedOnly = seen.map(({ event }) => event);
      await rig.advance(6 * minute);
      await finish(rig, end);
      await flush();
      return { seen, startedOnly };
    };
    const identity = { ...kind, imageTag: "default", sourceId: "seed" };

    const settled = await ended(
      () => undefined,
      async (_rig, end) => end.resolve(settledResult("seed")),
    );
    expect(settled.startedOnly, "started with the driver call, before it returns").toEqual([
      "seed.settle-started",
    ]);
    expect(settled.seen).toEqual([
      {
        event: "seed.settle-started",
        payload: { ...identity, leases: 3, trigger: "background" },
      },
      {
        event: "seed.settle-ended",
        payload: {
          ...identity,
          durationMs: 6 * minute,
          newSourceId: "seed-settled",
          outcome: "settled",
          sizeBytes: 1_800_000_000,
        },
      },
    ]);

    const cap = await ended(
      () => undefined,
      async (_rig, end) => end.resolve({ ...settledResult("seed"), reason: "cap" }),
    );
    expect(cap.seen.at(-1)?.payload).toMatchObject({ newSourceId: "seed-settled", outcome: "cap" });

    const failed = await ended(
      () => undefined,
      async (_rig, end) => end.reject(new Error("the simulator would not boot")),
    );
    expect(failed.seen.at(-1)?.payload).toEqual({
      ...identity,
      durationMs: 6 * minute,
      message: "the simulator would not boot",
      outcome: "failed",
    });

    const long = await ended(
      () => undefined,
      async (_rig, end) => end.reject(new Error("x".repeat(600))),
    );
    expect(
      long.seen.at(-1)?.payload,
      "the driver's message is cut at 500 characters",
    ).toMatchObject({ message: "x".repeat(500) });

    const aborts = {
      "daemon-stopping": (rig: SettlerRig) => rig.settler.stop(),
      "memory-pressure": async (rig: SettlerRig) => rig.pressure.reading(newDevicesPaused),
      nuke: (rig: SettlerRig) => rig.settler.holdWhile(async () => undefined),
    };
    for (const [reason, abort] of Object.entries(aborts)) {
      const run = await ended(
        (rig) => {
          rig.ios.settleSeed = (_id, signal) => abortable(signal);
        },
        async (rig) => {
          await abort(rig);
        },
      );
      expect(run.seen.at(-1)?.payload, reason).toEqual({
        ...identity,
        durationMs: 6 * minute,
        outcome: "aborted",
        reason,
      });
    }

    const operator = await settlerRig();
    const seen = seedEvents(operator);
    operator.ios.ensureSeed = async () => ({ leases: 7, settled: false, sourceId: "seed" });
    await operator.started();
    await operator.settler.settle(iphoneSpec, { onProgress: () => undefined });
    expect(seen.map(({ event, payload }) => ({ event, payload }))).toMatchObject([
      {
        event: "seed.settle-started",
        payload: { leases: 7, sourceId: "seed", trigger: "operator" },
      },
      { event: "seed.settle-ended", payload: { outcome: "settled", sourceId: "seed" } },
    ]);

    const already = await settlerRig();
    const none = seedEvents(already);
    already.ios.sources = [quick("seed", 3, { settled: true })];
    await already.started();
    await expect(
      already.settler.settle(iphoneSpec, { onProgress: () => undefined }),
    ).resolves.toMatchObject({ outcome: "already-settled", sourceId: "seed" });
    expect(none).toEqual([]);
  });
});
