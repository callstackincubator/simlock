import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { FakeDriver } from "../core/testing.js";
import { androidRequest, request, createHarness, seedReady } from "./test-create-leasing.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { businessEvent } from "../test-support/events.js";

describe("createLeasing: a lease's label reaches the driver's boot", () => {
  const slim = { ...request, mode: "slim", except: ["store"] } as const;
  const slimSpec = { ...request, mode: "slim", physical: false } as const;

  async function build() {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      platform: "ios",
      slimmableOsVersions: ["26.5"],
    });
    return createHarness({ driver, iosModes: ["full", "slim"] });
  }

  const cases = [
    { name: "provision", seed: "none", ask: request },
    { name: "boot of a shut-down device", seed: "shutdown", ask: request },
    { name: "reboot for an except lease", seed: "slim", ask: slim },
  ] as const;

  async function seeded(harness: Awaited<ReturnType<typeof build>>, seed: string) {
    if (seed === "slim") await seedReady(harness, slimSpec, "slim");
    if (seed !== "shutdown") return;
    const device = await seedReady(harness);
    await harness.registry.transitionDevice(
      device.id,
      "shutdown",
      businessEvent("device.shutdown", { deviceId: device.id, initiator: "test" }),
    );
  }

  /** why: the options of the one `makeReady` a lease of this case made, with or without a label. */
  async function bootOptionsOf(c: (typeof cases)[number], label: string | undefined) {
    const harness = await build();
    await seeded(harness, c.seed);
    const before = harness.driver.calls.length;
    await harness.engine.request(c.ask, {
      ownerId: "o",
      requesterId: "r",
      ...(label === undefined ? {} : { label }),
    });
    const boots = harness.driver.calls
      .slice(before)
      .filter((call) => call.operation === "makeReady");
    expect(boots, c.name).toHaveLength(1);
    return boots[0]!.arguments[1] as { label?: string };
  }

  it("passes the request's label to makeReady on a provision, a boot and a reboot, and none without one", async () => {
    for (const c of cases) {
      expect((await bootOptionsOf(c, "feature-x")).label, `${c.name} with a label`).toBe(
        "feature-x",
      );
      expect(await bootOptionsOf(c, undefined), `${c.name} without one`).not.toHaveProperty(
        "label",
      );
    }
  });
});

describe("createLeasing: a ready device's lease is named and granted warm", () => {
  const slimSpec = { ...request, mode: "slim", physical: false } as const;
  const slim = { ...request, mode: "slim", except: ["store"] } as const;

  interface Case {
    readonly name: string;
    readonly platform: "android" | "ios";
    readonly ask: typeof request | typeof androidRequest | typeof slim;
    readonly label?: string;
    readonly fails?: boolean;
    readonly names: number;
    /** why: the `shutdown` and `makeReady` calls the lease made; a confirmation on Android is one `makeReady`. */
    readonly boots: number;
    readonly source: "booted" | "warm";
    readonly warnings: number;
  }

  const labelled = { label: "feature-x", warnings: 0 } as const;
  const cases: readonly Case[] = [
    {
      ...labelled,
      name: "a driver with nameForLease",
      platform: "ios",
      ask: request,
      names: 1,
      boots: 0,
      source: "warm",
    },
    {
      ...labelled,
      name: "a driver with none",
      platform: "android",
      ask: androidRequest,
      names: 0,
      boots: 1,
      source: "warm",
    },
    {
      ...labelled,
      name: "a nameForLease that rejects",
      platform: "ios",
      ask: request,
      fails: true,
      names: 1,
      boots: 0,
      source: "warm",
      warnings: 1,
    },
    {
      ...labelled,
      name: "a lease with except",
      platform: "ios",
      ask: slim,
      names: 0,
      boots: 2,
      source: "booted",
    },
    {
      name: "no label, no except",
      platform: "ios",
      ask: request,
      names: 0,
      boots: 0,
      source: "warm",
      warnings: 0,
    },
    {
      name: "no label, with except",
      platform: "ios",
      ask: slim,
      names: 0,
      boots: 2,
      source: "booted",
      warnings: 0,
    },
  ];

  /** why: what one lease request on a ready device did to its driver, the log and the grant event. */
  async function lease(c: Case) {
    const sink = new MemoryLogSink();
    const driver = new FakeDriver({
      availableOsVersions: c.platform === "ios" ? ["26.5"] : ["36"],
      clock: new FakeClock(1_000),
      platform: c.platform,
      ...(c.ask === slim ? { slimmableOsVersions: ["26.5"] } : {}),
    });
    const harness = await createHarness({
      driver,
      iosModes: ["full", "slim"],
      logger: new JsonLinesLogger({ clock: new FakeClock(1_000), sink }),
    });
    if (c.ask === slim) await seedReady(harness, slimSpec, "slim");
    else await seedReady(harness, { ...c.ask, physical: false });
    if (c.fails === true) driver.failOn("nameForLease", 1, new Error("rename wedged"));
    const before = driver.calls.length;
    await harness.engine.request(c.ask, {
      ownerId: "o",
      requesterId: "r",
      ...(c.label === undefined ? {} : { label: c.label }),
    });
    const calls = driver.calls.slice(before);
    const granted = harness.bus.replay().filter((event) => event.event === "lease.granted");
    return {
      boots: calls.filter(
        (call) => call.operation === "makeReady" || call.operation === "shutdown",
      ),
      names: calls.filter((call) => call.operation === "nameForLease"),
      source: (granted.at(-1)?.payload as { source?: string } | undefined)?.source,
      warnings: sink.records.filter(
        (record) => record.message === "naming a warm device for a waiter failed",
      ),
    };
  }

  it("grants a ready device warm with no boot, naming it once by the label when the driver can, and reboots it only for an except list", async () => {
    for (const c of cases) {
      const done = await lease(c);
      expect(done.names, `${c.name}: names`).toHaveLength(c.names);
      for (const call of done.names) expect(call.arguments[1], c.name).toBe(c.label);
      expect(done.boots, `${c.name}: boots`).toHaveLength(c.boots);
      expect(done.source, `${c.name}: source`).toBe(c.source);
      expect(done.warnings, `${c.name}: warnings`).toHaveLength(c.warnings);
      if (c.fails === true) {
        expect(done.warnings[0]?.fields, c.name).toMatchObject({ step: "name" });
      }
      if (c.source === "booted" && c.label !== undefined) {
        expect(done.boots.at(-1)?.arguments[1], c.name).toMatchObject({ label: c.label });
      }
    }
  });
});
