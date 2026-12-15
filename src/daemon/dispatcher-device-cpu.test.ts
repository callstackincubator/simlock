import { describe, expect, it } from "vitest";

import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: a device's CPU figures", () => {
  const request = { model: "iPhone 17 Pro", platform: "ios" } as const;

  it("status.get and list.get give a device with figures a cpu field and any other no cpu key, a phone included", async () => {
    const cases = [
      ["both figures", { cores: 1.3, firstMinuteSeconds: 95.2 }],
      ["only the CPU now", { cores: 0.5 }],
      ["only the first minute", { firstMinuteSeconds: 12.5 }],
      ["none", undefined],
    ] as const;
    for (const [name, figures] of cases) {
      const { dispatcher, engine } = await buildDispatcher({
        deviceCpu: () => figures,
        physicalDevices: [
          {
            createdAt: 1,
            driverDeviceId: "00008110-001A2B3C4D5E",
            enrolledApps: [],
            id: "dev_phys",
            spec: { class: "phone", model: "iPhone 15 Pro", osVersion: "18.4" },
            state: "ready",
          },
        ],
      });
      await engine.convergeRunningCapacity();
      const lease = await dispatcher.dispatch("lease.request", request, session());

      const status = await dispatcher.dispatch("status.get", {}, session());
      const listed = (await dispatcher.dispatch(
        "list.get",
        { kind: "devices" },
        session({ role: "admin" }),
      )) as { id: string; cpu?: unknown }[];

      for (const devices of [status.devices ?? [], listed]) {
        const virtual = devices.find((device) => device.id === lease.device.id);
        if (figures === undefined) expect(virtual, name).not.toHaveProperty("cpu");
        else expect(virtual, name).toMatchObject({ cpu: figures });
        expect(
          devices.find((device) => device.id === "dev_phys"),
          name,
        ).not.toHaveProperty("cpu");
      }
    }
  });
});
