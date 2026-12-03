import { describe, expect, it } from "vitest";
import { createHarness, flush, request } from "./test-create-leasing.js";

const asking = { ownerId: "agent-1", requesterId: "agent-1" };

type Harness = Awaited<ReturnType<typeof createHarness>>;

const endings = (harness: Harness) =>
  harness.bus
    .replay()
    .filter((event) => event.event === "lease.released" || event.event === "lease.expired")
    .map((event) => [event.event, "reason" in event.payload ? event.payload.reason : undefined]);

async function after(harness: Harness, ms: number): Promise<void> {
  harness.clock.advance(ms);
  await flush();
}

describe("createLeasing idle leases", () => {
  it("ends a renewed but unused lease as idle at the idle limit, and only then, a use moving the deadline by a full limit, even when the end waited for the decision lock while the device was used, and never after leasing is disposed", async () => {
    const unused = await createHarness({ lease: { defaultTtlMs: 4_000, idleAfterMs: 1_800 } });
    const granted = await unused.engine.request(request, asking);
    await after(unused, 1_000);
    await unused.engine.renew(granted.lease.id);
    await after(unused, 799);
    expect(unused.registry.snapshot.leases).toHaveLength(1);
    await after(unused, 1);
    expect(unused.registry.snapshot.leases).toHaveLength(0);
    expect(unused.bus.replay().find((event) => event.event === "lease.released")?.payload).toEqual({
      deviceId: granted.device.id,
      grantedAt: granted.lease.grantedAt,
      leaseId: granted.lease.id,
      ownerId: "agent-1",
      reason: "idle",
    });

    const touched = await createHarness({ lease: { defaultTtlMs: 4_000_000, idleAfterMs: 1_800 } });
    const used = await touched.engine.request(request, asking);
    await after(touched, 1_000);
    touched.engine.use.touch(used.lease.id);
    await after(touched, 1_799);
    expect(touched.registry.snapshot.leases).toHaveLength(1);
    await after(touched, 1);
    expect(endings(touched)).toEqual([["lease.released", "idle"]]);

    for (const use of ["touch", "hold"] as const) {
      const racing = await createHarness({
        lease: { defaultTtlMs: 4_000_000, idleAfterMs: 1_800 },
      });
      const held = await racing.engine.request(request, asking);
      let openLock = (): void => undefined;
      const locked = racing.decisions.run(
        () => new Promise<void>((resolve) => void (openLock = resolve)),
      );
      await after(racing, 1_800);
      if (use === "touch") racing.engine.use.touch(held.lease.id);
      else racing.engine.use.hold(held.lease.id);
      openLock();
      await locked;
      await flush();
      expect(racing.registry.snapshot.leases, use).toHaveLength(1);
      expect(endings(racing), use).toEqual([]);
    }

    const off = await createHarness({ lease: { defaultTtlMs: 10_000_000, idleAfterMs: 0 } });
    await off.engine.request(request, asking);
    await after(off, 9_000_000);
    expect(off.registry.snapshot.leases).toHaveLength(1);
    expect(endings(off)).toEqual([]);

    const ttlFirst = await createHarness({ lease: { defaultTtlMs: 1_000, idleAfterMs: 1_800 } });
    await ttlFirst.engine.request(request, asking);
    await after(ttlFirst, 2_000);
    expect(endings(ttlFirst)).toEqual([["lease.expired", undefined]]);

    const released = await createHarness({ lease: { defaultTtlMs: 4_000, idleAfterMs: 1_800 } });
    const early = await released.engine.request(request, asking);
    await after(released, 500);
    await released.engine.release(early.lease.id, "explicit");
    await after(released, 5_000);
    expect(endings(released)).toEqual([["lease.released", "explicit"]]);
    expect(released.engine.use.read(early.lease.id)).toBeUndefined();

    const disposed = await createHarness({ lease: { defaultTtlMs: 4_000, idleAfterMs: 1_800 } });
    await disposed.engine.request(request, asking);
    disposed.engine.dispose();
    await after(disposed, 1_800);
    expect(endings(disposed)).toEqual([]);

    const before = await createHarness({ lease: { defaultTtlMs: 4_000_000, idleAfterMs: 1_800 } });
    await before.engine.request(request, asking);
    await after(before, 1_700);
    const restarted = await createHarness({
      driver: before.driver,
      lease: { defaultTtlMs: 4_000_000, idleAfterMs: 1_800 },
      state: before.state,
    });
    await restarted.engine.convergeRunningCapacity();
    expect(restarted.registry.snapshot.leases).toHaveLength(1);
    await after(restarted, 1_799);
    expect(restarted.registry.snapshot.leases).toHaveLength(1);
    await after(restarted, 1);
    expect(restarted.registry.snapshot.leases).toHaveLength(0);
    expect(endings(restarted)).toEqual([["lease.released", "idle"]]);

    const physical = await createHarness({ lease: { defaultTtlMs: 4_000, idleAfterMs: 1_800 } });
    const iPhone = await physical.registry.enrollPhysical({
      apps: [],
      class: "phone",
      driverDeviceId: "00008110-PHONE",
      model: "iPhone 15 Pro",
      osVersion: "18.4",
      platform: "ios",
    });
    physical.driver.setPhysicalPresence("00008110-PHONE", true);
    await physical.engine.request(
      { model: "iPhone 15 Pro", physical: true, platform: "ios" },
      asking,
    );
    await after(physical, 1_799);
    expect(physical.registry.snapshot.leases).toHaveLength(1);
    await after(physical, 1);
    expect(physical.registry.snapshot.leases).toHaveLength(0);
    expect(endings(physical)).toEqual([["lease.released", "idle"]]);
    expect(
      physical.registry.snapshot.devices.find((device) => device.id === iPhone.id),
    ).toMatchObject({
      state: "ready",
    });
  });
});
