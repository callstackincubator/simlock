import { describe, expect, it } from "vitest";

import { NoopLogger } from "../../ports/logging/index.js";
import { FakeProcessTable, type ProcessEntry } from "../../ports/supervision/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { businessEvent } from "../../test-support/events.js";
import { createHarness, flush } from "../test-component-installer.js";
import { createDeviceCpu } from "./index.js";

/** why: a process of a simulator as the fake driver names it: the root's command carries the driver's device id, a child's does not. */
const root = (id: string, cpuSeconds: number, pid = 100): ProcessEntry => ({
  command: `launchd_sim ${id}`,
  cpuSeconds,
  pid,
  ppid: 1,
});
const child = (pid: number, cpuSeconds: number, parent = 100): ProcessEntry => ({
  command: "SpringBoard",
  cpuSeconds,
  pid,
  ppid: parent,
});

async function rig({ start = true } = {}) {
  const harness = await createHarness();
  const table = new FakeProcessTable();
  const measured: { readonly deviceId: string; readonly cpuSeconds: number }[] = [];
  harness.bus.subscribe("device.cpu-measured", (envelope) => {
    measured.push({ cpuSeconds: envelope.payload.cpuSeconds, deviceId: envelope.payload.deviceId });
  });
  const cpu = createDeviceCpu({
    clock: harness.clock,
    drivers: harness.drivers,
    eventBus: harness.bus,
    logger: new NoopLogger(),
    processTable: table,
    registry: harness.registry,
  });
  if (start) cpu.start();
  const { registry } = harness;
  return {
    ...harness,
    cpu,
    measured,
    async register(driverDeviceId: string) {
      return registry.registerDevice({
        driverData: { fakeDeviceId: driverDeviceId },
        driverDeviceId,
        provisionDuration: 0,
        spec: { model: "iPhone 17", osVersion: "26.5", physical: false, platform: "ios" },
      });
    },
    async ready(deviceId: string) {
      await registry.transitionDevice(
        deviceId,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId }),
      );
    },
    async shutdown(deviceId: string) {
      await registry.transitionDevice(
        deviceId,
        "shutdown",
        businessEvent("device.shutdown", { deviceId, initiator: "test" }),
      );
    },
    async lease(deviceId: string) {
      await registry.createLease({
        deviceId,
        ownerId: "agent",
        requesterId: "agent",
        ttlDeadline: 10_000_000,
        ttlMs: 10_000_000,
      });
    },
    table,
  };
}

type Step =
  | { readonly table: readonly ProcessEntry[] }
  | { readonly after: number }
  | { readonly ready: string }
  | { readonly lease: string }
  | { readonly shutdown: string };

describe("createDeviceCpu", () => {
  it("emits device.cpu-measured once per run, 60 s after a device got ready, with the CPU-seconds its process tree used since the opening reading", async () => {
    const cases: readonly {
      readonly name: string;
      readonly steps: readonly Step[];
      readonly measured: readonly { readonly device: string; readonly cpuSeconds: number }[];
    }[] = [
      {
        measured: [{ cpuSeconds: 95, device: "phone-0" }],
        name: "20 CPU-seconds at ready and 115 after 60 s",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 59 },
          { table: [root("phone-0", 115)] },
          { after: 11 },
        ],
      },
      {
        measured: [{ cpuSeconds: 110, device: "phone-0" }],
        name: "a process that ended in between keeps its last reading",
        steps: [
          { table: [root("phone-0", 20), child(101, 10)] },
          { ready: "phone-0" },
          { after: 30 },
          { table: [root("phone-0", 60), child(101, 40)] },
          { after: 20 },
          { table: [root("phone-0", 100)] },
          { after: 20 },
        ],
      },
      {
        measured: [{ cpuSeconds: 87, device: "phone-0" }],
        name: "a process that started in between counts whole",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 30 },
          { table: [root("phone-0", 100), child(102, 7)] },
          { after: 40 },
        ],
      },
      {
        measured: [
          { cpuSeconds: 30, device: "phone-0" },
          { cpuSeconds: 50, device: "phone-1" },
        ],
        name: "two devices ready together get one figure each",
        steps: [
          { table: [root("phone-0", 10), root("phone-1", 10, 200)] },
          { ready: "phone-0" },
          { ready: "phone-1" },
          { after: 30 },
          { table: [root("phone-0", 40), root("phone-1", 60, 200)] },
          { after: 40 },
        ],
      },
      {
        measured: [{ cpuSeconds: 95, device: "phone-0" }],
        name: "a device leased right after it got ready gets the same figure",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { lease: "phone-0" },
          { after: 59 },
          { table: [root("phone-0", 115)] },
          { after: 11 },
        ],
      },
      {
        measured: [
          { cpuSeconds: 10, device: "phone-0" },
          { cpuSeconds: 40, device: "phone-0" },
        ],
        name: "a device shut down and ready again gets a second figure",
        steps: [
          { table: [root("phone-0", 5)] },
          { ready: "phone-0" },
          { after: 59 },
          { table: [root("phone-0", 15)] },
          { after: 11 },
          { shutdown: "phone-0" },
          { table: [root("phone-0", 0, 300)] },
          { ready: "phone-0" },
          { after: 59 },
          { table: [root("phone-0", 40, 300)] },
          { after: 11 },
        ],
      },
    ];

    for (const scenario of cases) {
      const { clock, measured, ready, register, shutdown, lease, table } = await rig();
      const ids = new Map<string, string>();
      for (const name of ["phone-0", "phone-1"]) ids.set(name, (await register(name)).id);
      for (const step of scenario.steps) {
        if ("table" in step) table.set(step.table);
        else if ("ready" in step) await ready(ids.get(step.ready) ?? "");
        else if ("lease" in step) await lease(ids.get(step.lease) ?? "");
        else if ("shutdown" in step) await shutdown(ids.get(step.shutdown) ?? "");
        else {
          const until = clock.now() + step.after * 1_000;
          await advanceUntil(clock, () => clock.now() >= until, {
            stepMs: 1_000,
            withinMs: step.after * 1_000,
          });
        }
      }
      expect(measured, scenario.name).toEqual(
        scenario.measured.map((figure) => ({
          cpuSeconds: figure.cpuSeconds,
          deviceId: ids.get(figure.device),
        })),
      );
    }
  });

  it("answers each running device's CPU now: what its process tree added between the two newest readings at least 10 s apart, per second", async () => {
    const { clock, cpu, ready, register, shutdown, table } = await rig();
    const device = await register("phone-0");
    table.set([root("phone-0", 10)]);
    await ready(device.id);
    await flush();
    expect(cpu.current(device.id)).toBeUndefined();

    table.set([root("phone-0", 29.5)]);
    const opened = clock.now();
    await advanceUntil(clock, () => clock.now() >= opened + 15_000, {
      stepMs: 1_000,
      withinMs: 15_000,
    });
    expect(cpu.current(device.id)).toEqual({ cores: 1.3 });

    await shutdown(device.id);
    expect(cpu.current(device.id)).toBeUndefined();
  });

  it("answers a device that was already running at start() from its second reading, and never a first minute", async () => {
    const { clock, cpu, measured, ready, register, table } = await rig({ start: false });
    const device = await register("phone-0");
    table.set([root("phone-0", 10)]);
    await ready(device.id);
    cpu.start();
    const started = clock.now();
    await flush();
    expect(cpu.current(device.id)).toBeUndefined();

    table.set([root("phone-0", 25)]);
    await advanceUntil(clock, () => clock.now() >= started + 15_000, {
      stepMs: 1_000,
      withinMs: 15_000,
    });
    expect(cpu.current(device.id)).toEqual({ cores: 1 });

    await advanceUntil(clock, () => clock.now() >= started + 90_000, {
      stepMs: 1_000,
      withinMs: 75_000,
    });
    expect(measured).toEqual([]);
  });
});
