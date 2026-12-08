import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { loadTestRegistry, openTestState } from "./testing.js";
import type { VirtualSpec } from "../driver-api/index.js";
import { businessEvent } from "../test-support/events.js";

const spec: VirtualSpec = {
  mode: "slim",
  model: "iPhone 16",
  osVersion: "26.5",
  physical: false,
  platform: "ios",
};

describe("Registry: a lease's needs", () => {
  it("keeps the needs a lease named on its virtual device and on its stored request across a reload, and on a physical device's request only", async () => {
    const clock = new FakeClock(1_000);
    const state = await openTestState();
    let next = 0;
    const load = () =>
      loadTestRegistry({
        clock,
        eventBus: new EventBus(clock),
        idGenerator: { generate: () => String((next += 1)) },
        state,
      });
    const registry = await load();
    const needs = ["push", "contacts"];
    const except = ["store"];
    const lease = async (name: string, named: { needs?: string[]; except?: string[] }) => {
      const device = await registry.registerDevice({
        driverData: { fakeDeviceId: name },
        driverDeviceId: name,
        provisionDuration: 0,
        spec,
      });
      await registry.transitionDevice(
        device.id,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
      );
      await registry.createLeaseRequest({
        id: `req_${name}`,
        ownerId: "agent",
        request: { platform: "ios", ...named },
        requesterId: name,
      });
      await registry.createLease({
        deviceId: device.id,
        ...named,
        ownerId: "agent",
        requesterId: name,
        ttlDeadline: 5_000,
        ttlMs: 4_000,
      });
      return device.id;
    };
    const needing = await lease("needing", { needs });
    const both = await lease("both", { except, needs });
    const plain = await lease("plain", {});
    const phone = await registry.enrollPhysical({
      apps: [],
      class: "phone",
      driverDeviceId: "udid-1",
      model: "iPhone 15",
      osVersion: "18.4",
      platform: "ios",
    });
    await registry.createLeaseRequest({
      id: "req_phone",
      ownerId: "agent",
      request: { needs, physical: true, platform: "ios" },
      requesterId: "phone",
    });
    await registry.createLease({
      deviceId: phone.id,
      needs,
      ownerId: "agent",
      requesterId: "phone",
      ttlDeadline: 5_000,
      ttlMs: 4_000,
    });

    const reloaded = await load();

    const deviceOf = (id: string) => reloaded.snapshot.devices.find((d) => d.id === id);
    expect(deviceOf(needing)).toMatchObject({ needs });
    expect(deviceOf(needing)).not.toHaveProperty("except");
    expect(deviceOf(both)).toMatchObject({ except, needs });
    expect(deviceOf(plain)).not.toHaveProperty("needs");
    expect(deviceOf(phone.id)).not.toHaveProperty("needs");
    const requestOf = (name: string) =>
      reloaded.leaseRequests().find((record) => record.id === `req_${name}`)?.request;
    expect(requestOf("needing")).toEqual({ needs, platform: "ios" });
    expect(requestOf("both")).toEqual({ except, needs, platform: "ios" });
    expect(requestOf("plain")).toEqual({ platform: "ios" });
    expect(requestOf("phone")).toEqual({ needs, physical: true, platform: "ios" });
  });
});
