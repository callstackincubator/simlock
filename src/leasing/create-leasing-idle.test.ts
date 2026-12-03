import { describe, expect, it } from "vitest";
import { createHarness, flush, request } from "./test-create-leasing.js";

const asking = { ownerId: "agent-1", requesterId: "agent-1" };

describe("createLeasing idle leases", () => {
  it("ends a renewed but unused lease as idle at the idle limit", async () => {
    const harness = await createHarness({ lease: { defaultTtlMs: 10_000, idleAfterMs: 1_800 } });
    const granted = await harness.engine.request(request, asking);

    harness.clock.advance(1_000);
    await harness.engine.renew(granted.lease.id);
    harness.clock.advance(799);
    await flush();
    expect(harness.registry.snapshot.leases).toHaveLength(1);

    harness.clock.advance(1);
    await flush();
    expect(harness.registry.snapshot.leases).toHaveLength(0);
    expect(harness.bus.replay().find((event) => event.event === "lease.released")?.payload).toEqual(
      {
        deviceId: granted.device.id,
        grantedAt: granted.lease.grantedAt,
        leaseId: granted.lease.id,
        ownerId: "agent-1",
        reason: "idle",
      },
    );
  });
});
