import { describe, expect, it } from "vitest";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { request, createHarness, flush, settledOrPending } from "./test-create-leasing.js";

/** why: a fake driver that offers the seed verbs: a settle that notices its abort and returns from it only when the test lets it, as a real driver takes time to; and an answer to whether a lease would make a seed. */
class SeedingDriver extends FakeDriver {
  signal: AbortSignal | undefined;
  returnFromAbort: (() => void) | undefined;
  readonly settleSeed = (_sourceId: string, { signal }: { readonly signal: AbortSignal }) =>
    new Promise<never>((_resolve, reject) => {
      this.signal = signal;
      signal.addEventListener(
        "abort",
        () => {
          this.returnFromAbort = () => reject(signal.reason);
        },
        { once: true },
      );
    });
  readonly needsSeedMake = async () => true;
}

/** why: a worker with one iOS slot, held by a background settle of the quick seed of another kind than the lease asks for. */
async function settlingWorker() {
  const driver = new SeedingDriver({
    availableOsVersions: ["26.5"],
    clock: new FakeClock(1_000),
    platform: "ios",
  });
  driver.setSources([
    { id: "seed", kind: "seed", leases: 3, model: "iPhone 17", osVersion: "26.5", settled: false },
  ]);
  const harness = await createHarness({ driver, warmPoolEnabled: false });
  const started: unknown[] = [];
  const ended: unknown[] = [];
  harness.bus.subscribe("seed.settle-started", (envelope) => started.push(envelope.payload));
  harness.bus.subscribe("seed.settle-ended", (envelope) => ended.push(envelope.payload));
  harness.engine.core.seedSettler.start();
  harness.clock.advance(5 * 60_000);
  await flush();
  return { driver, ended, harness, started };
}

describe("createLeasing: a lease of a new kind stops a background settle (#2415)", () => {
  it("stops the background settle that holds the worker's only slot and grants the lease in its place", async () => {
    const { driver, ended, harness, started } = await settlingWorker();
    expect(started, "a background settle holds the slot").toMatchObject([
      { sourceId: "seed", trigger: "background" },
    ]);
    const granted = harness.engine.request(request, { ownerId: "agent", requesterId: "agent" });
    await flush();
    expect(driver.signal?.aborted, "the settle is told to stop").toBe(true);
    expect(await settledOrPending(granted), "waits while the settle stops").toBe("still pending");
    driver.returnFromAbort?.();
    await flush();
    expect(ended, "the settle ended aborted for the seed make").toMatchObject([
      { outcome: "aborted", reason: "seed-make" },
    ]);
    expect(await settledOrPending(granted), "granted with no other event").toMatchObject({
      lease: { requesterId: "agent" },
    });
  });
});
