import { describe, expect, it } from "vitest";
import { UnknownLeaseError } from "../core/errors/index.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: lease.handover", () => {
  it("a lease's owner makes a handover credential stored under the lease's owner, an operator can too, another agent and an unknown lease and a malformed input are refused, and two handovers both work", async () => {
    const { clock, dispatcher, handovers } = await buildDispatcher();
    const grant = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_owner" }),
    );
    const lease = (grant as { lease: { id: string; grantedAt: number } }).lease;
    const handover = (leaseId: string, who: Parameters<typeof session>[0]) =>
      dispatcher.dispatch("lease.handover", { leaseId }, session(who));

    const made = await handover(lease.id, { principal: "tok_owner" });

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

    const byOperator = await handover(lease.id, { principal: "tok_operator", role: "admin" });
    await expect(handovers.verify(byOperator.secret)).resolves.toMatchObject({
      ownerId: "tok_owner",
    });
    await expect(handover(lease.id, { principal: "tok_other" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not authorized for lease.handover",
    });
    await expect(handover("lse_nothing", { principal: "tok_owner" })).rejects.toBeInstanceOf(
      UnknownLeaseError,
    );
    for (const bad of [
      { leaseId: "" },
      { leaseId: "x".repeat(257) },
      { leaseId: lease.id, extra: 1 },
    ]) {
      await expect(
        dispatcher.dispatch("lease.handover", bad, session({ principal: "tok_owner" })),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(byOperator.secret).not.toBe(made.secret);
    await expect(handovers.verify(made.secret)).resolves.toBeDefined();
  });
});
