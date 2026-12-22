import { describe, expect, it, vi } from "vitest";

import { createHarness, flush, request } from "./test-create-leasing.js";

describe("a baseline save that waits for another save", () => {
  it.each([
    { idleAfterMs: 0, waitMs: 30_000, during: "a wait shorter than its TTL and idle limit" },
    { idleAfterMs: 0, waitMs: 61_000, during: "a wait past its TTL" },
    { idleAfterMs: 20_000, waitMs: 30_000, during: "a wait past its idle limit" },
  ])(
    "saves the second lease's device once the first save ends, after $during",
    async ({ idleAfterMs, waitMs }) => {
      const harness = await createHarness({
        lease: { idleAfterMs },
        limits: {
          android: { maxDevices: 2, maxRunning: 2 },
          ios: { maxDevices: 3, maxRunning: 3 },
          maxRunning: 4,
        },
      });
      const lease = (who: string) =>
        harness.engine.request(request, { ownerId: who, requesterId: who, ttlMs: 60_000 });
      const first = await lease("one");
      const second = await lease("two");
      const saveSource = harness.driver.saveSource.bind(harness.driver);
      let finishFirst = (): void => undefined;
      const held = new Promise<void>((resolve) => (finishFirst = resolve));
      vi.spyOn(harness.driver, "saveSource").mockImplementationOnce(async (device) => {
        await held;
        return saveSource(device);
      });
      const save = (leaseId: string, name: string) =>
        harness.engine.core.baselines.save({ leaseId, name, requesterId: "admin" });

      const savingFirst = save(first.lease.id, "first");
      const savingSecond = save(second.lease.id, "second");
      savingSecond.catch(() => undefined);
      await flush();
      harness.clock.advance(waitMs);
      await flush();
      expect(harness.engine.core.baselines.current("second")).toBeUndefined();
      finishFirst();
      await savingFirst;

      await expect(savingSecond).resolves.toMatchObject({
        baseline: { name: "second" },
        leaseId: second.lease.id,
      });
    },
  );
});
