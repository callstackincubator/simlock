import { describe, expect, it, vi } from "vitest";

import { createHarness, flush, request } from "./test-create-leasing.js";

describe("a baseline save that waits for another save", () => {
  it.each([{ firstSaveOutlastsTheLease: false }, { firstSaveOutlastsTheLease: true }])(
    "keeps the second lease's device until its own save, when the first save outlasts that lease: $firstSaveOutlastsTheLease",
    async ({ firstSaveOutlastsTheLease }) => {
      const harness = await createHarness({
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
      harness.clock.advance(firstSaveOutlastsTheLease ? 61_000 : 30_000);
      await flush();
      finishFirst();
      await savingFirst;

      await expect(savingSecond).resolves.toMatchObject({ baseline: { name: "second" } });
    },
  );
});
