import { describe, expect, it } from "vitest";
import { buildDispatcher, session } from "./test-dispatcher.js";

async function twoLeases() {
  const built = await buildDispatcher();
  const grant = async (requesterId: string) => {
    const granted = await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios", requesterId },
      session({ principal: "tok_owner" }),
    );
    return (granted as { lease: { id: string } }).lease.id;
  };
  const first = await grant("a");
  const second = await grant("b");
  return { ...built, first, second };
}

describe("Dispatcher: a handover identity", () => {
  it("runs the allowlist on its own lease only, and refuses everything else with the scope refusal", async () => {
    const { dispatcher, clock, first, second } = await twoLeases();
    const handover = session({
      principal: "tok_owner",
      via: "handover",
      scope: { leaseId: first, handoverId: "hov_1", grantedAt: 1_000 },
    });
    const call = (operation: string, input: unknown) =>
      dispatcher.dispatch(operation as "lease.get", input as never, handover);
    const cannotCall = (operation: string) => ({
      code: "FORBIDDEN",
      message: `A handover credential cannot call ${operation}`,
    });
    const reachesOnly = {
      code: "FORBIDDEN",
      message: `A handover credential reaches only lease ${first}`,
    };

    await expect(call("lease.get", { leaseId: first })).resolves.toMatchObject({
      lease: { id: first },
    });
    await expect(call("lease.renew", { leaseId: first })).resolves.toMatchObject({ id: first });
    await expect(call("lease.list", {})).resolves.toMatchObject({
      leases: [{ id: first }],
    });
    await expect(call("identity.get", {})).resolves.toMatchObject({ via: "handover" });

    for (const [operation, input] of [
      ["lease.get", { leaseId: second }],
      ["lease.renew", { leaseId: second }],
      ["lease.release", { leaseId: second }],
      ["device.rotate", { leaseId: second, orientation: "landscape_left" }],
    ] as const) {
      await expect(call(operation, input)).rejects.toMatchObject(reachesOnly);
    }
    for (const [operation, input] of [
      ["device.exec", { leaseId: first, tool: "simctl", args: ["list"] }],
      ["lease.request", { model: "iPhone 17 Pro", platform: "ios" }],
      ["lease.cancel", {}],
      ["lease.handover", { leaseId: first }],
      ["token.list", {}],
      ["status.get", {}],
    ] as const) {
      await expect(call(operation, input)).rejects.toMatchObject(cannotCall(operation));
    }

    await expect(
      call("device.rotate", { leaseId: first, orientation: "landscape_left" }),
    ).rejects.toMatchObject({ message: "Device input is unavailable" });
    const ofAnotherOwner = session({ ...handover, principal: "tok_other" });
    await expect(
      dispatcher.dispatch("lease.get", { leaseId: first }, ofAnotherOwner),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED", message: "Unknown bearer token" });

    await expect(call("lease.release", { leaseId: first })).resolves.toEqual({ leaseId: first });
    await expect(call("lease.get", { leaseId: first })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      message: "Unknown bearer token",
    });

    clock.advance(5_000);
    await dispatcher.dispatch(
      "lease.request",
      {
        leaseId: first,
        model: "iPhone 17 Pro",
        osVersion: "26.5",
        platform: "ios",
        requesterId: "a",
      },
      session({ principal: "tok_owner" }),
    );
    await expect(call("lease.get", { leaseId: first })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      message: "Unknown bearer token",
    });
  });
});
