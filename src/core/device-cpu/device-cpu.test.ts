import { describe, expect, it } from "vitest";

import { NoopLogger } from "../../ports/logging/index.js";
import { FakeProcessTable, type ProcessEntry } from "../../ports/supervision/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { businessEvent } from "../../test-support/events.js";
import { createHarness } from "../test-component-installer.js";
import { createDeviceCpu } from "./index.js";

/** why: a simulator's tree as the fake driver names it: the root's command carries the driver's device id. */
function simulator(driverDeviceId: string, cpuSeconds: number): readonly ProcessEntry[] {
  return [{ command: `launchd_sim ${driverDeviceId}`, cpuSeconds, pid: 100, ppid: 1 }];
}

async function rig() {
  const harness = await createHarness();
  const table = new FakeProcessTable();
  const measured: { readonly payload: unknown }[] = [];
  harness.bus.subscribe("device.cpu-measured", (envelope) => {
    measured.push({ payload: envelope.payload });
  });
  const cpu = createDeviceCpu({
    clock: harness.clock,
    drivers: harness.drivers,
    eventBus: harness.bus,
    logger: new NoopLogger(),
    processTable: table,
    registry: harness.registry,
  });
  cpu.start();
  async function ready(driverDeviceId: string) {
    const device = await harness.registry.registerDevice({
      driverData: { fakeDeviceId: driverDeviceId },
      driverDeviceId,
      provisionDuration: 0,
      spec: { model: "iPhone 17", osVersion: "26.5", physical: false, platform: "ios" },
    });
    await harness.registry.transitionDevice(
      device.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
    );
    return device;
  }
  return { ...harness, cpu, measured, ready, table };
}

describe("createDeviceCpu", () => {
  it("emits device.cpu-measured once, 60 s after a device got ready, with the CPU-seconds its process tree used since the opening reading", async () => {
    const { clock, measured, ready, table } = await rig();
    table.set(simulator("phone-0", 20));
    const device = await ready("phone-0");
    const opened = clock.now();
    await advanceUntil(clock, () => clock.now() >= opened + 59_000, {
      stepMs: 1_000,
      withinMs: 59_000,
    });
    expect(measured).toEqual([]);

    table.set(simulator("phone-0", 115));
    await advanceUntil(clock, () => clock.now() >= opened + 70_000, {
      stepMs: 1_000,
      withinMs: 11_000,
    });

    expect(measured).toEqual([
      {
        payload: {
          cpuSeconds: 95,
          deviceId: device.id,
          mode: "full",
          model: "iPhone 17",
          osVersion: "26.5",
          platform: "ios",
          windowMs: 60_000,
        },
      },
    ]);
  });
});
