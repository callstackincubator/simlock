import { describe, expect, it } from "vitest";

import { createRoutingPolicy } from "../../routing.js";
import { catalogFixture, physicalDeviceFixture, statusFixture } from "../../test-support.js";
import type { WorkerView } from "../../worker-registry.js";
import { hasCapabilities } from "./has-capabilities.js";

type Capabilities = NonNullable<WorkerView["capabilities"]>;

function view(
  id: string,
  capabilities: Capabilities | undefined,
  overrides: Partial<WorkerView> = {},
): WorkerView {
  return {
    capacity: statusFixture().capacity,
    catalog: catalogFixture([{ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] }])
      .platforms,
    catalogReadAt: 1,
    ...(capabilities === undefined ? {} : { capabilities }),
    connection: "connected",
    devices: [],
    drained: false,
    health: "running",
    id,
    lastSeenAt: 1,
    leases: [],
    queueDepth: 0,
    ...overrides,
  } as WorkerView;
}

const REQUEST = { model: "iPhone 17", platform: "ios" as const };
const REQUIRES_AGENT_DEVICE = { ...REQUEST, requires: ["agent-device"] };

describe("has-capabilities", () => {
  const policy = createRoutingPolicy("warm-then-free");

  it("keeps a worker listing every required name as available, drops one listing it unavailable, off or not at all, keeps every worker when requires is empty, and applies to physical requests", () => {
    const available = view("wrk_a", [{ name: "agent-device", state: "available" }]);
    const unavailable = view("wrk_b", [
      { name: "agent-device", reason: "starting", state: "unavailable" },
    ]);
    const off = view("wrk_c", [{ name: "agent-device", state: "off" }]);
    const absent = view("wrk_d", [{ name: "x-other", state: "available" }]);
    const unread = view("wrk_e", undefined);
    const partly = view("wrk_f", [
      { name: "agent-device", state: "available" },
      { name: "x-other", state: "off" },
    ]);

    expect(hasCapabilities.check(available, REQUIRES_AGENT_DEVICE)).toBeUndefined();
    for (const lacking of [unavailable, off, absent, unread]) {
      expect(hasCapabilities.check(lacking, REQUIRES_AGENT_DEVICE)).toBeDefined();
    }
    expect(
      hasCapabilities.check(partly, { ...REQUEST, requires: ["agent-device"] }),
    ).toBeUndefined();
    expect(
      hasCapabilities.check(partly, { ...REQUEST, requires: ["agent-device", "x-other"] }),
    ).toBeDefined();
    for (const worker of [available, unavailable, off, absent, unread]) {
      expect(hasCapabilities.check(worker, { ...REQUEST, requires: [] })).toBeUndefined();
      expect(hasCapabilities.check(worker, REQUEST)).toBeUndefined();
    }
    expect(hasCapabilities.appliesToPhysical).toBe(true);
  });

  it("is a stage of warm-then-free that runs for a virtual request: the capable worker is picked over a lower-id worker without the capability", () => {
    const lacking = view("wrk_a", [{ name: "agent-device", state: "off" }]);
    const capable = view("wrk_b", [{ name: "agent-device", state: "available" }]);

    expect(policy.select(REQUEST, [lacking, capable])).toMatchObject({ workerId: "wrk_a" });
    expect(policy.select(REQUIRES_AGENT_DEVICE, [lacking, capable])).toMatchObject({
      workerId: "wrk_b",
    });
    expect(policy.select(REQUIRES_AGENT_DEVICE, [lacking])).toBeUndefined();
  });

  it("a physical request with requires is routed only to a capable worker", () => {
    const physical = { model: "iPhone 17", physical: true as const, platform: "ios" as const };
    const devices = [physicalDeviceFixture("dev_p", "ready", { model: "iPhone 17" })];
    const lacking = view("wrk_a", [{ name: "agent-device", state: "unavailable", reason: "x" }], {
      devices,
    });
    const capable = view("wrk_b", [{ name: "agent-device", state: "available" }], { devices });

    expect(policy.select(physical, [lacking, capable])).toMatchObject({ workerId: "wrk_a" });
    expect(
      policy.select({ ...physical, requires: ["agent-device"] }, [lacking, capable]),
    ).toMatchObject({ workerId: "wrk_b" });
    expect(policy.select({ ...physical, requires: ["agent-device"] }, [lacking])).toBeUndefined();
  });

  it("a physical request whose names the worker serves itself passes the capability stage even when no enrolled phone fits it", () => {
    const serving = view("wrk_a", [{ name: "agent-device", state: "available" }], {
      devices: [physicalDeviceFixture("dev_p", "ready", { model: "iPad Pro 13-inch" })],
    });

    expect(
      hasCapabilities.check(serving, {
        model: "iPhone 17",
        physical: true,
        platform: "ios",
        requires: ["agent-device"],
      }),
    ).toBeUndefined();
  });
});

describe("has-capabilities' reason", () => {
  it("names capability-missing for a worker lacking a required name as available, and nothing for one that lists it", () => {
    const available = view("wrk_a", [{ name: "agent-device", state: "available" }]);
    const off = view("wrk_b", [{ name: "agent-device", state: "off" }]);

    expect(hasCapabilities.check(available, REQUIRES_AGENT_DEVICE)).toBeUndefined();
    expect(hasCapabilities.check(off, REQUIRES_AGENT_DEVICE)).toEqual({
      reason: "capability-missing",
    });
    expect(hasCapabilities.check(view("wrk_c", undefined), REQUIRES_AGENT_DEVICE)).toEqual({
      reason: "capability-missing",
    });
  });
});

describe("virtual tags in routing", () => {
  const policy = createRoutingPolicy("warm-then-free");
  const ANDROID = { model: "Pixel 9", platform: "android" as const, requires: ["bank-network"] };
  const catalogWith = (tags: { readonly android?: string[]; readonly ios?: string[] }) =>
    catalogFixture([
      {
        models: ["Pixel 9"],
        platform: "android",
        runtimes: ["35"],
        ...(tags.android === undefined ? {} : { virtualTags: tags.android }),
      },
      {
        models: ["iPhone 17"],
        platform: "ios",
        runtimes: ["26.0"],
        ...(tags.ios === undefined ? {} : { virtualTags: tags.ios }),
      },
    ]).platforms;
  const worker = (id: string, tags: { android?: string[]; ios?: string[] }) =>
    view(id, [], { catalog: catalogWith(tags) });

  it("a virtual request with requires is placed on a worker whose platform carries every name, fails CAPABILITY_MISSING where none does, and waits for a busy or unread one", () => {
    const tagged = worker("wrk_b", { android: ["bank-network"] });
    const untagged = worker("wrk_a", {});
    const iosOnly = worker("wrk_c", { ios: ["bank-network"] });
    const capacity = statusFixture().capacity;
    const busy = {
      ...tagged,
      capacity: { ...capacity, android: { ...capacity.android, maxRunning: 0 } },
    };
    const { catalog: _catalog, catalogReadAt: _readAt, ...unread } = tagged;
    const physical = {
      model: "iPhone 17",
      physical: true as const,
      platform: "ios" as const,
      requires: ["bank-network"],
    };

    expect(policy.select(ANDROID, [untagged, tagged])).toMatchObject({ workerId: "wrk_b" });
    expect(policy.assess(ANDROID, [untagged, tagged]).kind).toBe("route-or-wait");
    expect(policy.assess(ANDROID, [untagged])).toMatchObject({ code: "CAPABILITY_MISSING" });
    const both = { ...ANDROID, requires: ["bank-network", "eu-west"] };
    expect(policy.assess(both, [tagged])).toMatchObject({ code: "CAPABILITY_MISSING" });
    expect(
      policy.select(both, [tagged, worker("wrk_e", { android: ["bank-network", "eu-west"] })]),
    ).toMatchObject({ workerId: "wrk_e" });
    expect(policy.assess(ANDROID, [iosOnly])).toMatchObject({ code: "CAPABILITY_MISSING" });
    expect(policy.select(ANDROID, [untagged, busy])).toBeUndefined();
    expect(policy.assess(ANDROID, [untagged, busy]).kind).toBe("route-or-wait");
    expect(policy.assess(ANDROID, [untagged, unread as WorkerView]).kind).toBe("route-or-wait");
    const phone = {
      ...worker("wrk_d", { ios: ["bank-network"] }),
      devices: [physicalDeviceFixture("dev_p", "ready", { model: "iPhone 17" })],
    };
    expect(policy.assess(physical, [phone])).toMatchObject({
      code: "CAPABILITY_MISSING",
    });
  });
});

describe("device tags in routing", () => {
  const policy = createRoutingPolicy("warm-then-free");
  const REQUEST = {
    model: "Pixel 8",
    physical: true as const,
    platform: "android" as const,
    requires: ["public-net"],
  };
  const worker = (
    id: string,
    devices: WorkerView["devices"],
    capabilities: Capabilities = [],
  ): WorkerView =>
    view(id, capabilities, {
      catalog: catalogFixture([{ models: ["Pixel 8"], platform: "android", runtimes: ["35"] }])
        .platforms,
      devices,
    });
  const phone = (
    id: string,
    state: "ready" | "leased",
    tags?: readonly string[],
    model = "Pixel 8",
  ) =>
    physicalDeviceFixture(id, state, {
      model,
      platform: "android",
      ...(tags === undefined ? {} : { tags }),
    });

  it("a physical request with requires is placed on the worker whose fitting phone holds the names left, waits while that phone is leased, fails CAPABILITY_MISSING when only untagged phones fit and UNKNOWN_MODEL when no phone fits", () => {
    const tagged = worker("wrk_b", [phone("dev_1", "ready", ["public-net"])]);
    const untagged = worker("wrk_a", [phone("dev_2", "ready")]);
    const leased = worker("wrk_b", [phone("dev_1", "leased", ["public-net"])]);
    const otherModel = worker("wrk_c", [phone("dev_3", "ready", ["public-net"], "Galaxy S23")]);
    const served = worker(
      "wrk_d",
      [phone("dev_4", "ready", ["public-net"])],
      [{ name: "eu-west", state: "available" }],
    );

    expect(policy.select(REQUEST, [untagged, tagged])).toMatchObject({ workerId: "wrk_b" });
    expect(policy.assess(REQUEST, [untagged, tagged]).kind).toBe("route-or-wait");
    expect(policy.select(REQUEST, [untagged, leased])).toBeUndefined();
    const mixed = worker("wrk_e", [
      phone("dev_5", "ready"),
      phone("dev_6", "leased", ["public-net"]),
    ]);
    expect(policy.select(REQUEST, [mixed])).toBeUndefined();
    expect(policy.explain(REQUEST, [mixed])).toEqual([
      { workerId: "wrk_e", zero: { reason: "no-free-physical" } },
    ]);
    expect(policy.assess(REQUEST, [untagged, leased]).kind).toBe("route-or-wait");
    expect(policy.assess(REQUEST, [untagged])).toMatchObject({ code: "CAPABILITY_MISSING" });
    expect(policy.assess(REQUEST, [otherModel, untagged])).toMatchObject({
      code: "CAPABILITY_MISSING",
    });
    expect(policy.assess({ ...REQUEST, model: "Pixel 7" }, [tagged])).toMatchObject({
      code: "UNKNOWN_MODEL",
    });
    const both = { ...REQUEST, requires: ["public-net", "eu-west"] };
    expect(policy.select(both, [tagged, served])).toMatchObject({ workerId: "wrk_d" });
  });
});
