import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { FakeDriver } from "../core/testing.js";
import { request, createHarness, seedReady } from "./test-create-leasing.js";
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
    { name: "provision", seed: "none", ask: request, xcodeSet: false },
    { name: "boot of a shut-down device", seed: "shutdown", ask: request, xcodeSet: false },
    { name: "reboot on Xcode's set", seed: "ready", ask: request, xcodeSet: true },
    { name: "reboot for an except lease", seed: "slim", ask: slim, xcodeSet: false },
  ] as const;

  async function seeded(harness: Awaited<ReturnType<typeof build>>, seed: string) {
    if (seed === "ready") await seedReady(harness);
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
    if (c.xcodeSet) {
      Object.defineProperty(harness.driver, "rebootReadyBeforeGrant", { value: true });
    }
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
  /** why: the `nameForLease` calls and the grant's source after one lease request on a ready device. */
  async function leaseReady(label: string | undefined) {
    const harness = await createHarness({
      driver: new FakeDriver({
        availableOsVersions: ["26.5"],
        clock: new FakeClock(1_000),
        platform: "ios",
      }),
    });
    await seedReady(harness);
    const before = harness.driver.calls.length;
    await harness.engine.request(request, {
      ownerId: "o",
      requesterId: "r",
      ...(label === undefined ? {} : { label }),
    });
    const calls = harness.driver.calls.slice(before);
    const granted = harness.bus.replay().filter((event) => event.event === "lease.granted");
    return {
      booted: calls.some((call) => call.operation === "shutdown" || call.operation === "makeReady"),
      names: calls.filter((call) => call.operation === "nameForLease"),
      source: (granted.at(-1)?.payload as { source?: string } | undefined)?.source,
    };
  }

  it("runs the driver's nameForLease once with the label before the grant, boots nothing, and grants warm", async () => {
    const named = await leaseReady("feature-x");
    expect(named.names).toHaveLength(1);
    expect(named.names[0]!.arguments[1]).toBe("feature-x");
    expect(named.booted).toBe(false);
    expect(named.source).toBe("warm");
  });
});
