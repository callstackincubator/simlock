import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../contract/operations/index.js";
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

const DAY_MS = 24 * 60 * 60_000;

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
    const refusedCalls = [
      ["device.exec", { leaseId: first, tool: "simctl", args: ["list"] }],
      ["lease.request", { model: "iPhone 17 Pro", platform: "ios" }],
      ["lease.cancel", {}],
      ["lease.handover", { leaseId: first }],
      ["token.list", {}],
      ["status.get", {}],
      ["device.attached", {}],
      ["device.tag", { id: "phone-1", tags: ["lab"] }],
      ["device.add", { platform: "ios", id: "phone-1" }],
      ["device.remove", { id: "phone-1" }],
      ["lease.release-all", {}],
      ["lease.release-run", { runId: "run-1" }],
    ] as const;
    for (const [operation, input] of refusedCalls) {
      await expect(call(operation, input)).rejects.toMatchObject(cannotCall(operation));
    }
    // why: the allowlist is the only door, so an operation the contract declares must be either one it lets through or one this table refuses; a new operation fails here until it is placed.
    const placed = new Set<string>([
      "lease.get",
      "lease.renew",
      "lease.release",
      "device.rotate",
      "lease.list",
      "identity.get",
      ...refusedCalls.map(([operation]) => operation),
    ]);
    const unplaced = Object.keys(OPERATIONS).filter((name) => !placed.has(name));
    expect(
      unplaced.filter((name) => name.startsWith("device.") || name.startsWith("lease.")),
    ).toEqual([]);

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

  // why: the scope check must hold after the wait for a converging daemon, which needs a dispatcher whose readiness this test holds open, so it cannot extend the test above.
  it("refuses a call parked behind a converging daemon when its lease ended and was granted again under the same id during the wait", async () => {
    let gate: Promise<void> | undefined;
    const { dispatcher, clock } = await buildDispatcher({
      awaitReady: () => {
        const parked = gate;
        gate = undefined;
        return parked ?? Promise.resolve();
      },
    });
    const owner = session({ principal: "tok_owner" });
    const request = {
      leaseId: "lse_chosen",
      model: "iPhone 17 Pro",
      osVersion: "26.5",
      platform: "ios",
      requesterId: "a",
    } as const;
    const first = (await dispatcher.dispatch("lease.request", request, owner)) as {
      lease: { grantedAt: number };
    };
    const handover = session({
      principal: "tok_owner",
      via: "handover",
      scope: { leaseId: "lse_chosen", handoverId: "hov_1", grantedAt: first.lease.grantedAt },
    });

    let open = (): void => undefined;
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const parked = dispatcher.dispatch("lease.release", { leaseId: "lse_chosen" }, handover);
    const outcome = parked.then(
      () => "released",
      (error: unknown) => (error as { code: string }).code,
    );
    await dispatcher.dispatch("lease.release", { leaseId: "lse_chosen" }, owner).catch(() => {});
    clock.advance(DAY_MS + 1);
    await dispatcher.dispatch("lease.request", request, owner);
    open();

    await expect(outcome).resolves.toBe("UNAUTHENTICATED");
    await expect(
      dispatcher.dispatch("lease.get", { leaseId: "lse_chosen" }, owner),
    ).resolves.toMatchObject({ lease: { id: "lse_chosen" } });
  });
});
