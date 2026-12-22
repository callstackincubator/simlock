import { describe, expect, it } from "vitest";

import type { VirtualDevice, VirtualSpec } from "../../driver-api/index.js";
import { capacityDevice, plannedCapacityDevice } from "./devices.js";

const slimSpec: VirtualSpec = {
  physical: false,
  mode: "slim",
  model: "iPhone 16",
  osVersion: "18.0",
  platform: "ios",
};
const fullSpec: VirtualSpec = {
  physical: false,
  model: "iPhone 16",
  osVersion: "18.0",
  platform: "ios",
};

function record(overrides: Partial<VirtualDevice>): VirtualDevice {
  return {
    physical: false,
    createdAt: 0,
    driverData: {},
    driverDeviceId: "udid",
    id: "device-1",
    mode: "full",
    spec: slimSpec,
    state: "ready",
    ...overrides,
  };
}

describe("capacity devices", () => {
  it("counts a device that has booted by the mode on its record, including when that differs from its spec's", () => {
    expect(capacityDevice(record({ mode: "full", spec: slimSpec, state: "ready" }))).toEqual({
      id: "device-1",
      mode: "full",
      platform: "ios",
      state: "ready",
    });
    expect(capacityDevice(record({ mode: "slim", spec: fullSpec, state: "leased" })).mode).toBe(
      "slim",
    );
    expect(capacityDevice(record({ mode: "slim", spec: slimSpec, state: "shutdown" })).mode).toBe(
      "slim",
    );
  });

  it("counts a device still provisioning at the full size, whatever its spec or record says", () => {
    expect(capacityDevice(record({ mode: "slim", spec: slimSpec, state: "provisioning" }))).toEqual(
      { id: "device-1", mode: "full", platform: "ios", state: "provisioning" },
    );
  });

  it("carries the backend of a registered and of a planned device, and none for a device with none", () => {
    const avd: VirtualSpec = { ...fullSpec, backend: "avd", platform: "android" };

    expect(capacityDevice(record({ spec: avd })).backend).toBe("avd");
    expect(plannedCapacityDevice(avd).backend).toBe("avd");
    expect(capacityDevice(record({ spec: fullSpec }))).not.toHaveProperty("backend");
    expect(plannedCapacityDevice(fullSpec)).not.toHaveProperty("backend");
  });

  it("counts a planned device at the full size whatever its spec's mode", () => {
    expect(plannedCapacityDevice(slimSpec)).toEqual({ mode: "full", platform: "ios" });
    expect(plannedCapacityDevice({ ...fullSpec, platform: "android" })).toEqual({
      mode: "full",
      platform: "android",
    });
  });
});
