import { describe, expect, it } from "vitest";

import { buildDispatcher, seedSlimDevice, session } from "./test-dispatcher.js";

describe("Dispatcher: lease.request with needs", () => {
  it("a client leases with needs and is granted a device reporting it", async () => {
    const needs = ["push", "contacts"];
    const ask = {
      model: "iPhone 17 Pro",
      platform: "ios",
      mode: "slim",
      osVersion: "26.5",
    } as const;

    const slimmed = await buildDispatcher({ driverOptions: { slimmableOsVersions: ["26.5"] } });
    const granted = await slimmed.dispatcher.dispatch(
      "lease.request",
      { ...ask, needs },
      session(),
    );
    const listed = await slimmed.dispatcher.dispatch(
      "list.get",
      { kind: "devices" },
      session({ role: "admin" }),
    );
    const status = await slimmed.dispatcher.dispatch("status.get", {}, session());
    expect(granted.device).toMatchObject({ needs, mode: "slim" });
    expect(
      slimmed.driver.calls.find((call) => call.operation === "makeReady")?.arguments[1],
    ).toMatchObject({ needs, mode: "slim", purpose: "prepare" });
    expect(
      (listed as { id: string; needs?: string[] }[]).find((d) => d.id === granted.device.id),
    ).toMatchObject({ needs });
    expect(status.devices?.find((d) => d.id === granted.device.id)).toMatchObject({ needs });
    expect(
      slimmed.eventBus.replay().find((event) => event.event === "lease.requested")?.payload,
    ).toMatchObject({ requestSpec: { needs } });

    // why: a ready device is booted again only when the worker turns a need off (ADR 0105 §4); each answer is one fake driver.
    for (const slimTurnsOff of [true, false]) {
      const warm = await buildDispatcher({
        driverOptions: { slimTurnsOff, slimmableOsVersions: ["26.5"] },
      });
      const registered = await seedSlimDevice(warm, "ready");
      const seededCalls = warm.driver.calls.length;
      const grantedWarm = await warm.dispatcher.dispatch(
        "lease.request",
        { ...ask, needs },
        session(),
      );
      const after = warm.driver.calls.slice(seededCalls);
      expect(grantedWarm.device, String(slimTurnsOff)).toMatchObject({
        id: registered.id,
        mode: "slim",
        needs,
      });
      expect(
        after
          .filter((call) => call.operation === "shutdown" || call.operation === "makeReady")
          .map((call) => call.operation),
        String(slimTurnsOff),
      ).toEqual(slimTurnsOff ? ["shutdown", "makeReady"] : []);
      if (slimTurnsOff) {
        expect(after.find((call) => call.operation === "makeReady")?.arguments[1]).toMatchObject({
          needs,
          mode: "slim",
          purpose: "prepare",
        });
      }
      expect(
        warm.eventBus.replay().find((event) => event.event === "lease.granted")?.payload,
      ).toMatchObject({ source: slimTurnsOff ? "booted" : "warm" });
    }
  });
});
