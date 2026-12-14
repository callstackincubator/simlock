import { describe, expect, it } from "vitest";
import type { DriverSettleResult } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import {
  request,
  createHarness,
  flush,
  seedReady,
  settledOrPending,
} from "./test-create-leasing.js";

/** why: a fake driver that offers the seed verbs: a settle the test ends, or that returns from its abort only when the test lets it, as a real driver takes time to; and the answer to whether a lease would make a seed. */
class SeedingDriver extends FakeDriver {
  signal: AbortSignal | undefined;
  makesSeed = true;
  #pending: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  readonly settleSeed = (sourceId: string, { signal }: { readonly signal: AbortSignal }) =>
    new Promise<DriverSettleResult>((resolve, reject) => {
      this.signal = signal;
      this.#pending = {
        reject,
        resolve: () =>
          resolve({ reason: "idle", settledAfterMs: 1, sourceId: `${sourceId}-settled` }),
      };
    });
  readonly needsSeedMake = async () => this.makesSeed;
  returnFromAbort(): void {
    this.#pending?.reject(this.signal?.reason);
  }
  endSettle(failure?: Error): void {
    if (failure === undefined) this.#pending?.resolve();
    else this.#pending?.reject(failure);
  }
}

const twoSlots = {
  android: { maxDevices: 1, maxRunning: 1 },
  ios: { maxDevices: 2, maxRunning: 2 },
  maxRunning: 2,
};

/** why: a worker whose iOS slots are held by a background settle of the quick seed of another kind than the lease asks for. */
async function settlingWorker(options: { readonly limits?: typeof twoSlots } = {}) {
  const driver = new SeedingDriver({
    availableOsVersions: ["26.5"],
    clock: new FakeClock(1_000),
    platform: "ios",
  });
  driver.setSources([
    { id: "seed", kind: "seed", leases: 3, model: "iPhone 17", osVersion: "26.5", settled: false },
  ]);
  const harness = await createHarness({
    driver,
    warmPoolEnabled: false,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const started: unknown[] = [];
  const ended: unknown[] = [];
  harness.bus.subscribe("seed.settle-started", (envelope) => started.push(envelope.payload));
  harness.bus.subscribe("seed.settle-ended", (envelope) => ended.push(envelope.payload));
  harness.engine.core.seedSettler.start();
  harness.clock.advance(5 * 60_000);
  await flush();
  expect(started, "a background settle holds a slot").toMatchObject([
    { sourceId: "seed", trigger: "background" },
  ]);
  return { driver, ended, harness };
}

const asking = { ownerId: "agent", requesterId: "agent" };

describe("createLeasing: a lease of a new kind stops a background settle (#2415)", () => {
  it("stops the background settle that holds the worker's only slot and grants the lease in its place", async () => {
    const { driver, ended, harness } = await settlingWorker();
    const granted = harness.engine.request(request, asking);
    await flush();
    expect(driver.signal?.aborted, "the settle is told to stop").toBe(true);
    expect(await settledOrPending(granted), "waits while the settle stops").toBe("still pending");
    driver.returnFromAbort();
    await flush();
    expect(ended, "the settle ended aborted for the seed make").toMatchObject([
      { outcome: "aborted", reason: "seed-make" },
    ]);
    expect(await settledOrPending(granted), "granted with no other event").toMatchObject({
      lease: { requesterId: "agent" },
    });
  });

  it("grants a lease with a free slot while the driver has not returned from the abort, refuses a no-wait one and lets the settle go on, and leaves it running for a ready device that fits", async () => {
    const free = await settlingWorker({ limits: twoSlots });
    const granted = free.harness.engine.request(request, asking);
    await flush();
    expect(free.driver.signal?.aborted, "free slot: the settle is told to stop").toBe(true);
    expect(
      await settledOrPending(granted),
      "free slot: granted before the abort returns",
    ).toMatchObject({
      lease: { requesterId: "agent" },
    });

    const refused = await settlingWorker();
    await expect(
      settledOrPending(refused.harness.engine.request(request, { ...asking, noWait: true })),
    ).resolves.toMatchObject({ name: "NoCapacityError" });
    expect(refused.driver.signal?.aborted, "no-wait: the settle goes on").toBe(false);

    const warm = await settlingWorker({ limits: twoSlots });
    await seedReady(warm.harness);
    const reused = warm.harness.engine.request(request, asking);
    expect(await settledOrPending(reused), "ready device: granted").toMatchObject({
      lease: { requesterId: "agent" },
    });
    expect(warm.driver.signal?.aborted, "ready device: the settle goes on").toBe(false);
  });

  it("grants a lease that waits for the slot of a settle once the settle ends, whether it saved or failed", async () => {
    for (const ending of ["saved", "failed"] as const) {
      const worker = await settlingWorker();
      worker.driver.makesSeed = false;
      const granted = worker.harness.engine.request(request, asking);
      await flush();
      expect(worker.driver.signal?.aborted, `${ending}: a seed to copy stops nothing`).toBe(false);
      expect(await settledOrPending(granted), `${ending}: waits for the slot`).toBe(
        "still pending",
      );
      worker.driver.endSettle(
        ending === "failed" ? new Error("the simulator would not boot") : undefined,
      );
      await flush();
      expect(
        await settledOrPending(granted),
        `${ending}: granted with no other event`,
      ).toMatchObject({
        lease: { requesterId: "agent" },
      });
    }
  });
});
