import { describe, expect, it } from "vitest";

import type { EventMap } from "../../bus/index.js";
import {
  JsonLinesLogger,
  MemoryLogSink,
  type Logger,
  NoopLogger,
} from "../../ports/logging/index.js";
import { FakeProcessTable, type ProcessEntry } from "../../ports/supervision/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { businessEvent } from "../../test-support/events.js";
import { FakeClock } from "../../ports/clock/index.js";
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

/** why: a process table that counts its reads and can hold one, so a test sees whether a second read starts while the first runs. */
class ProbeTable extends FakeProcessTable {
  reads = 0;
  #gate: Promise<void> = Promise.resolve();

  hold(): () => void {
    let release = (): void => undefined;
    this.#gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  override async list() {
    this.reads += 1;
    await this.#gate;
    return super.list();
  }
}

async function rig({ start = true, logger = new NoopLogger() as Logger } = {}) {
  const harness = await createHarness();
  const table = new ProbeTable();
  const measured: { readonly deviceId: string; readonly cpuSeconds: number }[] = [];
  const payloads: EventMap["device.cpu-measured"][] = [];
  harness.bus.subscribe("device.cpu-measured", (envelope) => {
    measured.push({ cpuSeconds: envelope.payload.cpuSeconds, deviceId: envelope.payload.deviceId });
    payloads.push(envelope.payload);
  });
  const cpu = createDeviceCpu({
    clock: harness.clock,
    drivers: harness.drivers,
    eventBus: harness.bus,
    logger,
    processTable: table,
    registry: harness.registry,
  });
  if (start) cpu.start();
  const { registry } = harness;
  return {
    ...harness,
    cpu,
    measured,
    payloads,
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
        businessEvent("device.shutdown", { deviceId, initiator: "lease-engine" }),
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
  | { readonly fail: true }
  | { readonly table: readonly ProcessEntry[] }
  | { readonly after: number }
  | { readonly ready: string }
  | { readonly lease: string }
  | { readonly shutdown: string };

/** why: one step of a script, run against the rig `play` made. */
async function apply(
  harness: Awaited<ReturnType<typeof rig>>,
  ids: ReadonlyMap<string, string>,
  step: Step,
): Promise<void> {
  if ("table" in step) harness.table.set(step.table);
  else if ("fail" in step) harness.table.failNext(new Error("ps timed out"));
  else if ("ready" in step) await harness.ready(ids.get(step.ready) ?? "");
  else if ("lease" in step) await harness.lease(ids.get(step.lease) ?? "");
  else if ("shutdown" in step) await harness.shutdown(ids.get(step.shutdown) ?? "");
  else {
    const until = harness.clock.now() + step.after * 1_000;
    await advanceUntil(harness.clock, () => harness.clock.now() >= until, {
      stepMs: 1_000,
      withinMs: step.after * 1_000,
    });
  }
}

/** why: runs a script against a fresh rig with two registered phones; a `table` step sets the process list, `after` moves the clock by seconds, `fail` makes the next reads fail until a table is set. */
async function play(steps: readonly Step[]) {
  const harness = await rig();
  const ids = new Map<string, string>();
  for (const name of ["phone-0", "phone-1"]) ids.set(name, (await harness.register(name)).id);
  for (const step of steps) await apply(harness, ids, step);
  return { ...harness, ids };
}

describe("createDeviceCpu", () => {
  it("emits device.cpu-measured once per run, 60 s after a device got ready, with the CPU-seconds its process tree used since the opening reading", async () => {
    const cases: readonly {
      readonly name: string;
      readonly steps: readonly Step[];
      readonly measured: readonly { readonly device: string; readonly cpuSeconds: number }[];
      readonly event?: Partial<EventMap["device.cpu-measured"]>;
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
        event: {
          mode: "full",
          model: "iPhone 17",
          osVersion: "26.5",
          platform: "ios",
          windowMs: 60_000,
        },
        measured: [{ cpuSeconds: 60, device: "phone-1" }],
        name: "a device that got ready between two readings is read again 60 s after its opening",
        steps: [
          { table: [root("phone-1", 10, 200)] },
          { ready: "phone-0" },
          { after: 7 },
          { ready: "phone-1" },
          { after: 59 },
          { table: [root("phone-1", 70, 200)] },
          { after: 1 },
          { table: [root("phone-1", 100, 200)] },
          { after: 10 },
        ],
      },
      {
        event: { windowMs: 75_000 },
        measured: [{ cpuSeconds: 60.3, device: "phone-0" }],
        name: "a minute closed by the beat after a failed read reports its real window and CPU-seconds to 0.1",
        steps: [
          { table: [root("phone-0", 10)] },
          { ready: "phone-0" },
          { after: 59 },
          { fail: true },
          { after: 1 },
          { table: [root("phone-0", 70.34)] },
          { after: 20 },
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
      const { ids, measured, payloads } = await play(scenario.steps);
      expect(measured, scenario.name).toEqual(
        scenario.measured.map((figure) => ({
          cpuSeconds: figure.cpuSeconds,
          deviceId: ids.get(figure.device),
        })),
      );
      if (scenario.event !== undefined)
        expect(payloads[0], scenario.name).toMatchObject(scenario.event);
    }
  });

  it("gives a device whose first minute cannot be seen whole no first-minute figure and no event", async () => {
    const cases: readonly { readonly name: string; readonly steps: readonly Step[] }[] = [
      {
        name: "control: the same steps as a whole minute give an event",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 30 },
          { table: [root("phone-0", 50)] },
          { after: 40 },
        ],
      },
      {
        name: "control: the opening reading began exactly 5 s after ready",
        steps: [
          { table: [] },
          { ready: "phone-0" },
          { after: 5 },
          { table: [root("phone-0", 20)] },
          { ready: "phone-1" },
          { after: 75 },
        ],
      },
      {
        name: "control: the closing reading began exactly 75 s after the opening one",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 55 },
          { fail: true },
          { after: 5 },
          { table: [root("phone-0", 50)] },
          { after: 15 },
        ],
      },
      {
        name: "released after 40 s",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 40 },
          { shutdown: "phone-0" },
          { after: 40 },
        ],
      },
      {
        name: "the root is another process at a later reading (a reboot)",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 30 },
          { table: [root("phone-0", 3, 300)] },
          { after: 40 },
        ],
      },
      {
        name: "the opening reading failed",
        steps: [
          { fail: true },
          { ready: "phone-0" },
          { table: [root("phone-0", 20)] },
          { after: 70 },
        ],
      },
      {
        name: "the opening reading began more than 5 s after ready",
        steps: [
          { table: [] },
          { ready: "phone-0" },
          { after: 6 },
          { table: [root("phone-0", 20)] },
          { ready: "phone-1" },
          { after: 75 },
        ],
      },
      {
        name: "the closing reading began more than 75 s after the opening one",
        steps: [
          { table: [root("phone-0", 20)] },
          { ready: "phone-0" },
          { after: 55 },
          { fail: true },
          { after: 21 },
          { table: [root("phone-0", 50)] },
          { ready: "phone-1" },
          { after: 40 },
        ],
      },
      {
        name: "two processes could be the root",
        steps: [
          { table: [root("phone-0", 20), root("phone-0", 20, 400)] },
          { ready: "phone-0" },
          { after: 70 },
        ],
      },
      {
        name: "no process is the root",
        steps: [{ table: [root("phone-9", 20)] }, { ready: "phone-0" }, { after: 70 }],
      },
    ];

    for (const scenario of cases) {
      const { cpu, ids, measured } = await play(scenario.steps);
      const wholeMinute = scenario.name.startsWith("control");
      expect(measured.length, scenario.name).toBe(wholeMinute ? 1 : 0);
      expect(
        cpu.current(ids.get("phone-0") ?? "")?.firstMinuteSeconds !== undefined,
        scenario.name,
      ).toBe(wholeMinute);
    }
  });

  it("keeps a first minute already measured through a later reboot", async () => {
    const harness = await play([
      { table: [root("phone-0", 20)] },
      { ready: "phone-0" },
      { after: 59 },
      { table: [root("phone-0", 50)] },
      { after: 11 },
      { table: [root("phone-0", 1, 300)] },
      { after: 5 },
    ]);
    const { cpu, ids } = harness;
    const phone = ids.get("phone-0") ?? "";
    expect(cpu.current(phone)).toEqual({ firstMinuteSeconds: 30 });

    harness.table.set([root("phone-0", 16, 300)]);
    await apply(harness, ids, { after: 15 });
    expect(cpu.current(phone)).toEqual({ cores: 1, firstMinuteSeconds: 30 });

    harness.table.failNext(new Error("ps timed out"));
    await apply(harness, ids, { after: 15 });
    expect(cpu.current(phone)).toEqual({ firstMinuteSeconds: 30 });
  });

  it("answers each running device's CPU now: what its process tree added between the two newest readings at least 10 s apart, per second", async () => {
    const { clock, cpu, ready, register, shutdown, table } = await rig();
    const device = await register("phone-0");
    table.set([root("phone-0", 10)]);
    await ready(device.id);
    await flush();
    expect(cpu.current(device.id)).toBeUndefined();

    const opened = clock.now();
    const advance = async (seconds: number) => {
      await advanceUntil(clock, () => clock.now() >= opened + seconds * 1_000, {
        stepMs: 1_000,
        withinMs: seconds * 1_000,
      });
    };
    // why: two devices that get ready after 5 s and 8 s each read the whole list, so the device has readings 5 s and 7 s before its beat at 15 s, and only the one 10 s before it is old enough.
    table.set([root("phone-0", 18)]);
    await advance(5);
    await ready((await register("phone-1")).id);
    table.set([root("phone-0", 20)]);
    await advance(8);
    await ready((await register("phone-2")).id);
    table.set([root("phone-0", 29.57)]);
    await advance(15);
    expect(cpu.current(device.id)).toEqual({ cores: 1.16 });

    table.set([root("phone-0", 44.5)]);
    await advance(30);
    expect(cpu.current(device.id)).toEqual({ cores: 1 });

    await shutdown(device.id);
    expect(cpu.current(device.id)).toBeUndefined();
  });

  it.each([
    {
      title: "the root is gone from the process list",
      broken: [root("phone-1", 70, 200)],
      throws: false,
    },
    {
      title: "two processes fit its root",
      broken: [root("phone-0", 40), root("phone-0", 40, 101), root("phone-1", 70, 200)],
      throws: false,
    },
    {
      title: "its driver's cpuRoot throws",
      broken: [root("phone-0", 40), root("phone-1", 70, 200)],
      throws: true,
    },
  ])(
    "gives a device no CPU now, and logs nothing, when $title, while another device keeps its figure",
    async ({ broken, throws }) => {
      const sink = new MemoryLogSink();
      const rigged = await rig({ logger: new JsonLinesLogger({ clock: new FakeClock(0), sink }) });
      const { clock, cpu, ios, ready, register, table } = rigged;
      const first = await register("phone-0");
      const second = await register("phone-1");
      table.set([root("phone-0", 10), root("phone-1", 10, 200)]);
      await ready(first.id);
      await ready(second.id);
      const step = async (seconds: number) => {
        const until = clock.now() + seconds * 1_000;
        await advanceUntil(clock, () => clock.now() >= until, {
          stepMs: 1_000,
          withinMs: seconds * 1_000,
        });
      };
      table.set([root("phone-0", 40), root("phone-1", 40, 200)]);
      await step(15);
      expect(cpu.current(first.id)).toEqual({ cores: 2 });
      expect(cpu.current(second.id)).toEqual({ cores: 2 });

      table.set(broken);
      if (throws) {
        ios.cpuRoot = (device) => {
          if (device.deviceId === "phone-0") throw new Error("no root");
          return 200;
        };
      }
      await step(15);
      expect(cpu.current(first.id)).toBeUndefined();
      expect(cpu.current(second.id)).toEqual({ cores: 2 });
      expect(sink.records).toEqual([]);
    },
  );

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

  it("reads the process list only while a virtual device is ready or leased, one read at a time, and a failed read is no figure and no crash", async () => {
    const reads = await rig();
    await reads.registry.enrollPhysical({
      apps: [],
      class: "phone",
      driverDeviceId: "phone-usb",
      model: "iPhone 15 Pro",
      osVersion: "18.4",
      platform: "ios",
    });
    const device = await reads.register("phone-0");
    const idle = reads.clock.now();
    await advanceUntil(reads.clock, () => reads.clock.now() >= idle + 60_000, {
      stepMs: 5_000,
      withinMs: 60_000,
    });
    expect(reads.table.reads).toBe(0);

    reads.table.set([root("phone-0", 10)]);
    await reads.ready(device.id);
    await flush();
    expect(reads.table.reads).toBe(1);
    const release = reads.table.hold();
    const held = reads.clock.now();
    await advanceUntil(reads.clock, () => reads.clock.now() >= held + 30_000, {
      stepMs: 5_000,
      withinMs: 30_000,
      pending: () => false,
    });
    expect(reads.table.reads).toBe(2);
    release();
    await flush();
    await advanceUntil(reads.clock, () => reads.clock.now() >= held + 45_000, {
      stepMs: 5_000,
      withinMs: 15_000,
    });
    expect(reads.table.reads).toBe(3);

    await reads.shutdown(device.id);
    const stopped = reads.clock.now();
    await advanceUntil(reads.clock, () => reads.clock.now() >= stopped + 60_000, {
      stepMs: 5_000,
      withinMs: 60_000,
    });
    expect(reads.table.reads).toBe(3);
  });

  it("logs one warning for a run of failed reads and one line when it reads again, never a command line, and the CPU now goes until a good read", async () => {
    const sink = new MemoryLogSink();
    const { clock, cpu, ready, register, table } = await rig({
      logger: new JsonLinesLogger({ clock: new FakeClock(0), sink }),
    });
    const device = await register("phone-0");
    table.set([root("phone-0", 10)]);
    await ready(device.id);
    const step = async (seconds: number) => {
      const until = clock.now() + seconds * 1_000;
      await advanceUntil(clock, () => clock.now() >= until, {
        stepMs: 1_000,
        withinMs: seconds * 1_000,
      });
    };
    table.set([root("phone-0", 40)]);
    await step(15);
    expect(cpu.current(device.id)).toEqual({ cores: 2 });
    expect(sink.records).toEqual([]);

    table.failNext(new Error("ps timed out"));
    await step(45);
    expect(cpu.current(device.id)).toBeUndefined();
    expect(sink.records.map((record) => [record.level, record.message])).toEqual([
      ["warn", "could not read the process list for device CPU"],
    ]);
    expect(sink.records[0]?.fields).toEqual({ error: "ps timed out" });

    table.set([root("phone-0", 70)]);
    await step(45);
    expect(cpu.current(device.id)).toEqual({ cores: 0, firstMinuteSeconds: 60 });
    expect(sink.records.map((record) => [record.level, record.message])).toEqual([
      ["warn", "could not read the process list for device CPU"],
      ["info", "device CPU is read again"],
    ]);
    expect(JSON.stringify(sink.records)).not.toContain("launchd_sim");
  });

  it("leaves no timer and sends no event after dispose(), not even for a read that was still running", async () => {
    const { clock, cpu, measured, ready, register, table } = await rig();
    const device = await register("phone-0");
    table.set([root("phone-0", 10)]);
    await ready(device.id);
    const reads = table.reads;
    cpu.dispose();
    expect(clock.pendingTimerCount).toBe(0);

    const second = await register("phone-1");
    await ready(second.id);
    const disposed = clock.now();
    await advanceUntil(clock, () => clock.now() >= disposed + 120_000, {
      stepMs: 10_000,
      withinMs: 120_000,
    });
    expect(table.reads).toBe(reads);
    expect(measured).toEqual([]);

    // why: a read still running when dispose() is called reports nothing when it ends.
    const busy = await rig();
    const running = await busy.register("phone-0");
    busy.table.set([root("phone-0", 20)]);
    await busy.ready(running.id);
    await flush();
    const opened = busy.clock.now();
    await advanceUntil(busy.clock, () => busy.clock.now() >= opened + 59_000, {
      stepMs: 1_000,
      withinMs: 59_000,
    });
    busy.table.set([root("phone-0", 115)]);
    const release = busy.table.hold();
    await advanceUntil(busy.clock, () => busy.clock.now() >= opened + 60_000, {
      stepMs: 1_000,
      withinMs: 1_000,
      pending: () => false,
    });
    busy.cpu.dispose();
    release();
    await flush();
    expect(busy.measured).toEqual([]);
  });
});
