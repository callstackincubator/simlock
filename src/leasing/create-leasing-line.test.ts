import { describe, expect, it } from "vitest";
import { request, createHarness, flush } from "./test-create-leasing.js";

describe("createLeasing: with the warm pool off every waiting request plans (#2037)", () => {
  const twoSlots = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 2, maxRunning: 2 },
    maxRunning: 2,
  };
  const asking = (requesterId: string) => ({ ownerId: requesterId, requesterId });

  it("starts a device for each of two waiting requests at once when two slots free together", async () => {
    const harness = await createHarness({ limits: twoSlots, warmPoolEnabled: false });
    const first = await harness.engine.request(request, asking("holder-1"));
    const second = await harness.engine.request(request, asking("holder-2"));
    void harness.engine.request(request, asking("waiter-1"));
    void harness.engine.request(request, asking("waiter-2"));
    await flush();
    expect(harness.engine.queueDepth).toBe(2);
    const started = () =>
      harness.driver.calls.filter((call) => call.operation === "makeReady").length;
    const before = started();
    harness.driver.hangMakeReady();

    await Promise.all([
      harness.engine.release(first.lease.id, "explicit"),
      harness.engine.release(second.lease.id, "explicit"),
    ]);
    await flush();

    expect(started() - before).toBe(2);
  });
});
