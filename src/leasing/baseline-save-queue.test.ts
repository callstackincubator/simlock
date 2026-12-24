import { describe, expect, it, vi } from "vitest";

import { UnknownLeaseError } from "../core/errors/index.js";
import { createHarness, flush, request, settledOrPending } from "./test-create-leasing.js";

async function queuedSaves(lease: { idleAfterMs: number } = { idleAfterMs: 0 }) {
  const harness = await createHarness({
    lease,
    limits: {
      android: { maxDevices: 2, maxRunning: 2 },
      ios: { maxDevices: 3, maxRunning: 3 },
      maxRunning: 4,
    },
  });
  const leaseFor = (who: string) =>
    harness.engine.request(request, { ownerId: who, requesterId: who, ttlMs: 60_000 });
  const first = await leaseFor("one");
  const second = await leaseFor("two");
  const saveSource = harness.driver.saveSource.bind(harness.driver);
  const holdNextSave = (): (() => void) => {
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    vi.spyOn(harness.driver, "saveSource").mockImplementationOnce(async (device) => {
      await held;
      return saveSource(device);
    });
    return finish;
  };
  const finishFirst = holdNextSave();
  const save = (leaseId: string, name: string) =>
    harness.engine.core.baselines.save({ leaseId, name, requesterId: "admin" });
  const savingFirst = save(first.lease.id, "first");
  const savingSecond = save(second.lease.id, "second");
  savingSecond.catch(() => undefined);
  await flush();
  return { finishFirst, first, harness, holdNextSave, second, savingFirst, savingSecond };
}

describe("a baseline save that waits for another save", () => {
  it.each([
    { idleAfterMs: 0, waitMs: 30_000, during: "a wait shorter than its TTL and idle limit" },
    { idleAfterMs: 0, waitMs: 61_000, during: "a wait past its TTL" },
    { idleAfterMs: 20_000, waitMs: 30_000, during: "a wait past its idle limit" },
  ])(
    "saves the second lease's device once the first save ends, after $during",
    async ({ idleAfterMs, waitMs }) => {
      const { finishFirst, harness, savingFirst, savingSecond, second } = await queuedSaves({
        idleAfterMs,
      });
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

  it("has ended the second lease while its save waits, so a renew or a release of it answers an unknown lease and the first save's end does not undo that", async () => {
    const { finishFirst, harness, savingFirst, savingSecond, second } = await queuedSaves();

    const renewed = await settledOrPending(harness.engine.renew(second.lease.id));
    const released = await settledOrPending(harness.engine.release(second.lease.id, "explicit"));
    const leaseIds = harness.engine.core.registry.snapshot.leases.map((held) => held.id);
    finishFirst();
    await savingFirst;
    const renewedAfterFirst = await settledOrPending(harness.engine.renew(second.lease.id));
    await savingSecond;

    expect(renewedAfterFirst).toBeInstanceOf(UnknownLeaseError);
    expect(renewed).toBeInstanceOf(UnknownLeaseError);
    expect(released).toBeInstanceOf(UnknownLeaseError);
    expect(leaseIds).not.toContain(second.lease.id);
    expect(harness.engine.core.baselines.current("second")).toMatchObject({ version: 1 });
  });

  it("is waited for by a stop, which finishes once the queued save has saved its device and not before", async () => {
    const { finishFirst, harness, holdNextSave, savingFirst, savingSecond } = await queuedSaves();
    const finishSecond = holdNextSave();

    const stopping = harness.engine.leasing.settle();
    const whileFirstSaves = await settledOrPending(stopping);
    finishFirst();
    await savingFirst;
    const whileSecondSaves = await settledOrPending(stopping);
    finishSecond();
    await stopping;
    await savingSecond;

    expect(whileFirstSaves).toBe("still pending");
    expect(whileSecondSaves).toBe("still pending");
    expect(harness.engine.core.baselines.current("second")).toMatchObject({ version: 1 });
    expect(
      harness.engine.core.registry.snapshot.devices.filter(
        (device) => device.state === "reclaiming",
      ),
    ).toEqual([]);
  });
});
