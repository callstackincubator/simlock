import { describe, expect, it } from "vitest";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: lease.handover", () => {
  it("a lease's owner makes a handover credential, and the lease's owner is the one stored", async () => {
    const { clock, dispatcher, handovers } = await buildDispatcher();
    const grant = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_owner" }),
    );
    const lease = (grant as { lease: { id: string; grantedAt: number } }).lease;

    const made = await dispatcher.dispatch(
      "lease.handover",
      { leaseId: lease.id },
      session({ principal: "tok_owner" }),
    );

    expect(made.secret).toMatch(/^slk_/);
    expect(made.handover).toEqual({
      id: expect.stringMatching(/^hov_/),
      leaseId: lease.id,
      createdAt: clock.now(),
    });
    await expect(handovers.verify(made.secret)).resolves.toMatchObject({
      id: made.handover.id,
      leaseId: lease.id,
      leaseGrantedAt: lease.grantedAt,
      ownerId: "tok_owner",
    });
  });
});
