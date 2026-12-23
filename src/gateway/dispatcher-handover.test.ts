import { describe, expect, it } from "vitest";
import { deviceFixture, leaseFixture, statusFixture } from "./test-support.js";
import { harness, session } from "./test-dispatcher.js";

function hostedLease() {
  const built = harness();
  built.workers.connected("wrk_1", "mac-mini-1", "0.3.0");
  built.workers.refresh("wrk_1", {
    capacity: statusFixture().capacity,
    devices: [deviceFixture("dev_1", "leased")],
    health: "running",
    leases: [leaseFixture("lease_1", "dev_1"), leaseFixture("lease_2", "dev_1")],
    queueDepth: 0,
  });
  for (const id of ["lease_1", "lease_2"]) {
    built.leaseIndex.add({
      gatewayLeaseId: `wrk_1.${id}`,
      grantedAt: 7,
      ownerId: "tok_owner",
      requesterId: id,
      workerId: "wrk_1",
      workerLeaseId: id,
    });
  }
  return built;
}

describe("GatewayDispatcher: handover", () => {
  it("stores a handover on the gateway for a lease's owner and announces it under the gateway's lease id, refuses another agent and an unknown lease, and holds a handover identity to its lease", async () => {
    const { dispatcher, eventBus, handovers, leaseIndex } = hostedLease();
    const first = "wrk_1.lease_1";
    const second = "wrk_1.lease_2";
    const owner = session({ principal: "tok_owner", role: "agent", via: "token" });

    const made = await dispatcher.dispatch("lease.handover", { leaseId: first }, owner);
    expect(made).toEqual({
      secret: "slk_handover_1",
      handover: { id: "hov_1", leaseId: first, createdAt: 1_000 },
    });
    expect(handovers.records).toEqual([
      expect.objectContaining({ leaseId: first, leaseGrantedAt: 7, ownerId: "tok_owner" }),
    ]);
    await dispatcher.dispatch("lease.handover", { leaseId: second }, session());
    expect(handovers.records.at(-1)).toMatchObject({ leaseId: second, ownerId: "tok_owner" });
    await expect(
      dispatcher.dispatch(
        "lease.handover",
        { leaseId: first },
        session({ principal: "tok_other", role: "agent", via: "token" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      dispatcher.dispatch("lease.handover", { leaseId: "nothing" }, owner),
    ).rejects.toMatchObject({ code: "UNKNOWN_LEASE" });

    const announced = eventBus.replay().filter(({ event }) => event.startsWith("lease."));
    expect(announced.map(({ event, module, payload }) => ({ event, module, payload }))).toEqual([
      {
        event: "lease.handover-created",
        module: "gateway",
        payload: { leaseId: first, handoverId: "hov_1", requesterId: "tok_owner" },
      },
      {
        event: "lease.handover-created",
        module: "gateway",
        payload: { leaseId: second, handoverId: "hov_2", requesterId: session().principal },
      },
    ]);

    const handed = session({
      principal: "tok_owner",
      role: "agent",
      via: "handover",
      scope: { leaseId: first, handoverId: "hov_1", grantedAt: 7 },
    });
    await expect(dispatcher.dispatch("lease.list", {}, handed)).resolves.toMatchObject({
      leases: [{ id: first }],
    });
    await expect(
      dispatcher.dispatch("lease.get", { leaseId: second }, handed),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: `A handover credential reaches only lease ${first}`,
    });
    await expect(
      dispatcher.dispatch("lease.handover", { leaseId: first }, handed),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "A handover credential cannot call lease.handover",
    });
    await expect(
      dispatcher.dispatch(
        "lease.get",
        { leaseId: "wrk_1.gone" },
        session({ ...handed, scope: { leaseId: "wrk_1.gone", handoverId: "hov_9", grantedAt: 7 } }),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED", message: "Unknown bearer token" });

    leaseIndex.add({
      gatewayLeaseId: first,
      grantedAt: 9,
      ownerId: "tok_owner",
      requesterId: "lease_1",
      workerId: "wrk_1",
      workerLeaseId: "lease_1",
    });
    await expect(dispatcher.dispatch("lease.list", {}, handed)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      message: "Unknown bearer token",
    });
  });
});
