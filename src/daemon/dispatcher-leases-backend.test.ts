import { describe, expect, it } from "vitest";

import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: a virtual device's backend", () => {
  it("lease.request, status.get and list.get show an Android virtual device's backend in its spec, and an iOS device and a phone show none", async () => {
    const { dispatcher, engine } = await buildDispatcher({
      extraDrivers: [
        new FakeDriver({
          availableOsVersions: ["36"],
          backend: "avd",
          clock: new FakeClock(1_000),
          platform: "android",
        }),
      ],
      physicalDevices: [
        {
          createdAt: 1,
          driverDeviceId: "00008110-001A2B3C4D5E",
          enrolledApps: [],
          id: "dev_phys",
          spec: { class: "phone", model: "iPhone 15", osVersion: "18.4" },
          state: "ready",
        },
      ],
    });
    await engine.convergeRunningCapacity();
    const agent = session({ principal: "tok_owner" });
    const android = await dispatcher.dispatch(
      "lease.request",
      { model: "Pixel 8", osVersion: "36", platform: "android", requesterId: "android" },
      agent,
    );
    const ios = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios", requesterId: "ios" },
      agent,
    );

    const status = await dispatcher.dispatch("status.get", {}, agent);
    const listed = (await dispatcher.dispatch(
      "list.get",
      { kind: "devices" },
      session({ role: "admin" }),
    )) as { id: string; spec: { backend?: string } }[];

    expect(android.device.spec).toMatchObject({ backend: "avd" });
    expect(ios.device.spec).not.toHaveProperty("backend");
    for (const devices of [status.devices ?? [], listed]) {
      const specs = Object.fromEntries(devices.map((device) => [device.id, device.spec]));
      expect(specs[android.device.id]).toMatchObject({ backend: "avd", platform: "android" });
      expect(specs[ios.device.id]).not.toHaveProperty("backend");
      expect(specs["dev_phys"]).not.toHaveProperty("backend");
    }
  });
});
