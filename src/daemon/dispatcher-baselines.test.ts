import { describe, expect, it, vi } from "vitest";

import { classifyError } from "./error-code.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: baseline.remove while a copy is reclaiming", () => {
  it("refuses the remove with DEVICE_BUSY naming the reclaiming device, and removes the baseline once its reclaim ends", async () => {
    const { clock, dispatcher, registry } = await buildDispatcher({
      driverOptions: { latencyMs: { shutdown: 1_000 } },
    });
    const admin = session({ role: "admin" });
    const operator = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session(),
    );
    await dispatcher.dispatch(
      "baseline.save",
      { leaseId: operator.lease.id, name: "checkout" },
      admin,
    );
    const copy = await dispatcher.dispatch(
      "lease.request",
      { baseline: "checkout", platform: "ios" },
      session(),
    );
    const stateOf = (): string | undefined =>
      registry.snapshot.devices.find((device) => device.id === copy.device.id)?.state;
    await dispatcher.dispatch("lease.release", { leaseId: copy.lease.id }, session());
    await vi.waitFor(() => expect(stateOf()).toBe("reclaiming"));

    const refusal = await dispatcher.dispatch("baseline.remove", { name: "checkout" }, admin).then(
      () => undefined,
      (rejected: unknown) => rejected,
    );

    expect(refusal).toMatchObject({
      code: "DEVICE_BUSY",
      details: { id: copy.device.id, reason: "reclaiming" },
    });
    await vi.waitFor(() => {
      clock.advance(1_000);
      expect(stateOf()).toBe("deleted");
    });
    expect(await dispatcher.dispatch("baseline.remove", { name: "checkout" }, admin)).toEqual({
      deletedDevices: [],
      name: "checkout",
      versions: [1],
    });
  });
});

describe("Dispatcher: baseline.remove while a copy is being made", () => {
  it("removes the baseline without waiting for the copy, deletes the copy once it is made, and ends the request that wanted it as UNKNOWN_BASELINE", async () => {
    const { clock, dispatcher, registry } = await buildDispatcher({
      driverOptions: { latencyMs: { makeReady: 1_000 } },
    });
    const admin = session({ role: "admin" });
    const finish = async <Result>(pending: Promise<Result>): Promise<Result> => {
      let done = false;
      void pending.then(
        () => (done = true),
        () => (done = true),
      );
      await vi.waitFor(() => {
        clock.advance(1_000);
        expect(done).toBe(true);
      });
      return pending;
    };
    const operator = await finish(
      dispatcher.dispatch(
        "lease.request",
        { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
        session(),
      ),
    );
    await dispatcher.dispatch(
      "baseline.save",
      { leaseId: operator.lease.id, name: "checkout" },
      admin,
    );
    const copyRequest = dispatcher.dispatch(
      "lease.request",
      { baseline: "checkout", platform: "ios" },
      session(),
    );
    await vi.waitFor(() =>
      expect(
        registry.snapshot.virtualDevices.some(
          (device) => device.spec.baseline?.name === "checkout" && device.state !== "deleted",
        ),
      ).toBe(true),
    );
    const making = registry.snapshot.virtualDevices.find(
      (device) => device.spec.baseline?.name === "checkout" && device.state !== "deleted",
    );

    const removed = await dispatcher.dispatch("baseline.remove", { name: "checkout" }, admin);
    const ended = await finish(
      copyRequest.then(
        () => undefined,
        (rejected: unknown) => rejected,
      ),
    );

    expect(removed).toEqual({ deletedDevices: [], name: "checkout", versions: [1] });
    expect(ended).toMatchObject({ code: "UNKNOWN_BASELINE" });
    await vi.waitFor(() => {
      clock.advance(1_000);
      expect(registry.snapshot.devices.find((device) => device.id === making?.id)?.state).toBe(
        "deleted",
      );
    });
  });
});

describe("Dispatcher: baseline.save on a device its driver refuses to save", () => {
  it("answers BAD_REQUEST with the driver's words and leaves the lease held, and saves a device the driver does not refuse", async () => {
    const refused = new Set<string>();
    const { dispatcher, registry } = await buildDispatcher({
      driverOptions: {
        saveRefusal: (device) =>
          refused.has(device.deviceId)
            ? "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one"
            : undefined,
      },
    });
    const admin = session({ role: "admin" });
    const lease = async (principal: string) =>
      await dispatcher.dispatch(
        "lease.request",
        { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
        session({ principal }),
      );
    const refusedLease = await lease("tok_one");
    refused.add(
      registry.snapshot.virtualDevices.find((device) => device.id === refusedLease.device.id)!
        .driverDeviceId,
    );
    const savedLease = await lease("tok_two");

    const refusal = await dispatcher
      .dispatch("baseline.save", { leaseId: refusedLease.lease.id, name: "checkout" }, admin)
      .then(
        () => undefined,
        (rejected: unknown) => rejected,
      );

    expect(classifyError(refusal)).toBe("BAD_REQUEST");
    expect(refusal).toMatchObject({
      message:
        "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one",
    });
    expect(registry.snapshot.leases.map((held) => held.id)).toContain(refusedLease.lease.id);
    await expect(
      dispatcher.dispatch(
        "baseline.save",
        { leaseId: savedLease.lease.id, name: "checkout" },
        admin,
      ),
    ).resolves.toMatchObject({ baseline: { name: "checkout", version: 1 } });
  });
});
