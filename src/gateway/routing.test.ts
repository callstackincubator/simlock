import { describe, expect, it } from "vitest";

import { createRoutingPolicy } from "./routing.js";
import {
  canServe,
  freeCapacity,
  freeSlot,
  healthy,
  idleQueue,
  memoryPressure,
  ramBudget,
  takesRequests,
  warmHit,
} from "./routing/index.js";
import {
  catalogFixture,
  deviceFixture,
  physicalDeviceFixture,
  statusFixture,
} from "./test-support.js";
import type { WorkerView } from "./worker-registry.js";

const REQUEST = {
  physical: false,
  model: "iPhone 17",
  osVersion: "26.0",
  platform: "ios" as const,
};

function view(id: string, overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    catalog: catalogFixture([{ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] }])
      .platforms,
    catalogReadAt: 1,
    connection: "connected",
    devices: [],
    drained: false,
    health: "running",
    id,
    lastSeenAt: 1,
    leases: [],
    capacity: statusFixture().capacity,
    queueDepth: 0,
    ...overrides,
  };
}

describe("the registered warm-then-free policy", () => {
  const policy = createRoutingPolicy("warm-then-free");

  function withIos(slots: { maxRunning: number; running?: number; reserved?: number }) {
    return {
      ...statusFixture().capacity,
      ios: { ...statusFixture().capacity.ios, ...slots },
    };
  }

  it("picks the worker with the most free running capacity, even when it sorts last by id", () => {
    const tight = view("wrk_a_tight", {
      capacity: withIos({ maxRunning: 10, reserved: 4, running: 4 }),
    });
    const roomy = view("wrk_z_roomy", { capacity: withIos({ maxRunning: 5 }) });

    expect(policy.select(REQUEST, [tight, roomy])).toEqual({
      reason: "free-capacity",
      stage: "free-capacity",
      workerId: "wrk_z_roomy",
    });
  });

  it("the gateway picks the same worker for a request whether or not the views carry load", () => {
    const load = { cpu: { busyPercent: 100, cores: 2, limited: false }, readAt: 1 };
    const quiet = view("wrk_a_quiet", { capacity: withIos({ maxRunning: 5 }) });
    const busy = view("wrk_z_busy", { capacity: withIos({ maxRunning: 9 }) });

    const without = policy.select(REQUEST, [quiet, busy]);
    const withLoad = policy.select(REQUEST, [
      { ...quiet, load: { readAt: 1 } },
      { ...busy, load },
    ]);

    expect(without).toMatchObject({ workerId: "wrk_z_busy" });
    expect(withLoad).toEqual(without);
  });

  it("picks a worker with a warm device over a cold one with more free running capacity", () => {
    const cold = view("wrk_a_cold", { capacity: withIos({ maxRunning: 5 }) });
    const warm = view("wrk_z_warm", {
      capacity: withIos({ maxRunning: 1 }),
      devices: [deviceFixture("dev_1", "ready")],
    });

    expect(policy.select(REQUEST, [cold, warm])).toEqual({
      reason: "warm-hit",
      stage: "warm-hit",
      workerId: "wrk_z_warm",
    });
  });

  it("does not dispatch a full request as a warm hit to a slim warm device while another worker has free capacity", () => {
    const cold = view("wrk_a_cold", { capacity: withIos({ maxRunning: 5 }) });
    const slim = view("wrk_z_slim", {
      capacity: withIos({ maxRunning: 1 }),
      devices: [deviceFixture("dev_slim", "ready", "slim")],
    });

    expect(policy.select({ ...REQUEST, mode: "full" }, [cold, slim])).toEqual({
      reason: "free-capacity",
      stage: "free-capacity",
      workerId: "wrk_a_cold",
    });
  });

  it("does not dispatch a slim request as a warm hit to a full warm device while another worker has free capacity", () => {
    const cold = view("wrk_a_cold", { capacity: withIos({ maxRunning: 5 }) });
    const full = view("wrk_z_full", {
      capacity: withIos({ maxRunning: 1 }),
      devices: [deviceFixture("dev_full", "ready", "full")],
    });

    expect(policy.select({ ...REQUEST, mode: "slim" }, [cold, full])).toEqual({
      reason: "free-capacity",
      stage: "free-capacity",
      workerId: "wrk_a_cold",
    });
  });

  it("counts a ready Android device as a warm hit for a lease that requires one backend only when the device is of that backend", () => {
    const pixel = (id: string, backend: string) => ({
      ...deviceFixture(id, "ready"),
      spec: {
        backend,
        model: "Pixel 8",
        osVersion: "34",
        physical: false,
        platform: "android" as const,
      },
    });
    const both = (id: string, device: ReturnType<typeof pixel>) =>
      view(id, {
        catalog: catalogFixture([
          {
            models: ["Pixel 8"],
            platform: "android",
            runtimes: ["34"],
            virtualTags: ["avd", "redroid"],
          },
        ]).platforms,
        devices: [device],
      });
    const android = { model: "Pixel 8", osVersion: "34", platform: "android" as const };
    // why: workers are walked in id order, so each row puts the worker of the other backend first.
    const pick = (backend: "avd" | "redroid", other: "avd" | "redroid") => {
      const first = both(`wrk_0_${other}`, pixel(`dev_${other}`, other));
      const second = both(`wrk_1_${backend}`, pixel(`dev_${backend}`, backend));
      const request = {
        ...android,
        requires: [backend],
        backend: { id: backend, imageTags: backend === "avd" },
      };
      return [backend, policy.select(request, [first, second]), warmHit.score(first, request)];
    };

    expect(policy.select(android, [both("wrk_0_avd", pixel("dev_avd", "avd"))])).toEqual({
      reason: "warm-hit",
      stage: "warm-hit",
      workerId: "wrk_0_avd",
    });
    expect([pick("redroid", "avd"), pick("avd", "redroid")]).toEqual([
      ["redroid", { reason: "warm-hit", stage: "warm-hit", workerId: "wrk_1_redroid" }, 0],
      ["avd", { reason: "warm-hit", stage: "warm-hit", workerId: "wrk_1_avd" }, 0],
    ]);
  });

  it.each([
    ["starting", "starting" as const],
    ["failed", "failed" as const],
    ["not reporting its health", undefined],
  ])("sends a worker that is %s nothing while a healthy one serves", (_label, health) => {
    const { health: _drop, ...base } = view("wrk_a", {
      devices: [deviceFixture("dev_1", "ready")],
    });
    const sick = health === undefined ? base : { ...base, health };

    expect(policy.select(REQUEST, [sick, view("wrk_b")])?.workerId).toBe("wrk_b");
    expect(policy.select(REQUEST, [sick])).toBeUndefined();
  });

  it("passes over a worker with its own waiters queued, warm device or not", () => {
    const warmQueued = view("wrk_a", {
      devices: [deviceFixture("dev_1", "ready")],
      queueDepth: 1,
    });
    const coldQueued = view("wrk_a", { queueDepth: 1 });

    for (const queued of [warmQueued, coldQueued]) {
      expect(policy.select(REQUEST, [queued, view("wrk_b")])?.workerId).toBe("wrk_b");
      expect(policy.select(REQUEST, [queued])).toBeUndefined();
    }
  });

  it("picks a worker whose only slot is held by its own warm device, ahead of the free-slot check", () => {
    const warm = view("wrk_a", {
      capacity: withIos({ maxRunning: 1, running: 1 }),
      devices: [deviceFixture("dev_1", "ready")],
    });

    expect(policy.select(REQUEST, [warm, view("wrk_b")])).toMatchObject({
      reason: "warm-hit",
      workerId: "wrk_a",
    });
    expect(policy.select(REQUEST, [warm])).toMatchObject({ workerId: "wrk_a" });
  });

  it("drops a worker with no free slot before it ranks RAM, so a worker at its budget with a free slot is picked", () => {
    const full = view("wrk_a", { capacity: withIos({ maxRunning: 1, running: 1 }) });
    const capacity = withIos({ maxRunning: 1 });
    const atBudget = view("wrk_b", {
      capacity: { ...capacity, ios: { ...capacity.ios, atRamBudget: true } },
    });

    expect(policy.select(REQUEST, [full, atBudget])).toMatchObject({ workerId: "wrk_b" });
  });

  it("passes over a worker at its RAM budget while another has room, and asks it when it is the only one", () => {
    const atBudget = (maxRunning: number) => ({
      ...withIos({ maxRunning }),
      ios: { ...withIos({ maxRunning }).ios, atRamBudget: true },
    });
    const roomy = view("wrk_a", { capacity: withIos({ maxRunning: 1 }) });
    const full = view("wrk_b", { capacity: atBudget(5) });

    expect(policy.select(REQUEST, [full, roomy])).toMatchObject({ workerId: "wrk_a" });
    const equal = view("wrk_b", { capacity: atBudget(1) });
    expect(policy.select(REQUEST, [equal, roomy])).toEqual({
      reason: "free-capacity",
      stage: "ram-budget",
      workerId: "wrk_a",
    });
    expect(policy.select(REQUEST, [full])).toMatchObject({ workerId: "wrk_b" });
  });

  it("ranks a worker whose new devices are paused below one that is not, still picks it for a warm device or when every worker is paused, explains it as memory-pressure, and ranks warming-paused as calm", () => {
    const paused = (
      id: string,
      step: "none" | "warming-paused" | "new-devices-paused",
      maxRunning: number,
      devices: WorkerView["devices"] = [],
    ) =>
      view(id, {
        capacity: { ...withIos({ maxRunning }), memoryPressure: { step } },
        devices,
      });
    // why: wrk_a has more free capacity, so only the pressure rank can prefer wrk_b over it.
    const pausedRoomy = paused("wrk_a", "new-devices-paused", 5);
    const calm = paused("wrk_b", "none", 1);

    expect(policy.select(REQUEST, [pausedRoomy, calm])).toMatchObject({ workerId: "wrk_b" });
    expect(
      policy.select(REQUEST, [
        paused("wrk_a", "new-devices-paused", 5, [deviceFixture("dev_1", "ready")]),
        calm,
      ]),
    ).toMatchObject({ reason: "warm-hit", workerId: "wrk_a" });
    expect(
      policy.select(REQUEST, [pausedRoomy, paused("wrk_b", "new-devices-paused", 1)]),
    ).toMatchObject({
      workerId: "wrk_a",
    });
    expect(policy.explain(REQUEST, [pausedRoomy, calm])).toMatchObject([
      { workerId: "wrk_a", zero: { capacityReason: "memory-pressure", reason: "full" } },
      { workerId: "wrk_b" },
    ]);
    expect(policy.select(REQUEST, [paused("wrk_a", "warming-paused", 5), calm])).toMatchObject({
      workerId: "wrk_a",
    });
  });

  it("still picks a worker at its RAM budget for a warm device it holds", () => {
    const capacity = withIos({ maxRunning: 1 });
    const atBudget = view("wrk_a", {
      capacity: { ...capacity, ios: { ...capacity.ios, atRamBudget: true } },
      devices: [deviceFixture("dev_1", "ready")],
    });

    expect(policy.select(REQUEST, [atBudget, view("wrk_b")])).toMatchObject({
      reason: "warm-hit",
      workerId: "wrk_a",
    });
  });

  it("keeps a worker whose running slots hold only devices that are not leased, and a request no warm device fits is dispatched to it at once", () => {
    const other = {
      ...deviceFixture("dev_1", "ready"),
      spec: { physical: false, model: "iPhone 17", osVersion: "25.0", platform: "ios" as const },
    };
    const capacity = statusFixture().capacity;
    const platformHeld = view("wrk_a", {
      capacity: {
        ...capacity,
        global: { ...capacity.global, running: 1, warm: 1 },
        ios: { ...capacity.ios, maxRunning: 1, running: 1, warm: 1 },
      },
      devices: [other],
    });
    const globalHeld = view("wrk_a", {
      capacity: {
        ...capacity,
        global: { ...capacity.global, maxRunning: 1, running: 1, warm: 1 },
        ios: { ...capacity.ios, running: 1, warm: 1 },
      },
      devices: [other],
    });

    for (const held of [platformHeld, globalHeld]) {
      expect(policy.select(REQUEST, [held])).toMatchObject({ workerId: "wrk_a" });
    }
  });

  it("passes over a worker with no free global slot although its platform has one", () => {
    const capacity = statusFixture().capacity;
    const noGlobal = view("wrk_a", {
      capacity: { ...capacity, global: { ...capacity.global, maxRunning: 1, running: 1 } },
    });

    expect(capacity.ios.maxRunning - capacity.ios.running - capacity.ios.reserved).toBeGreaterThan(
      0,
    );
    expect(policy.select(REQUEST, [noGlobal, view("wrk_b")])?.workerId).toBe("wrk_b");
    expect(policy.select(REQUEST, [noGlobal])).toBeUndefined();
  });

  it("counts a reserved slot as taken, on the platform and globally, when it looks for a free one", () => {
    const capacity = statusFixture().capacity;
    const platformReserved = view("wrk_a", {
      capacity: { ...capacity, ios: { ...capacity.ios, maxRunning: 1, reserved: 1 } },
    });
    const globalReserved = view("wrk_a", {
      capacity: { ...capacity, global: { ...capacity.global, maxRunning: 1, reserved: 1 } },
    });

    for (const full of [platformReserved, globalReserved]) {
      expect(policy.select(REQUEST, [full, view("wrk_b")])?.workerId).toBe("wrk_b");
      expect(policy.select(REQUEST, [full])).toBeUndefined();
    }
  });

  it("looks at the request's platform only when it asks about the RAM budget", () => {
    const capacity = statusFixture().capacity;
    const androidFull = view("wrk_a", {
      capacity: { ...capacity, android: { ...capacity.android, atRamBudget: true } },
    });

    expect(policy.select(REQUEST, [androidFull, view("wrk_b")])?.workerId).toBe("wrk_a");
  });
});

describe("the warm-then-free policy for a physical request", () => {
  const policy = createRoutingPolicy("warm-then-free");
  const PHYSICAL = { model: "iPhone 17", physical: true as const, platform: "ios" as const };
  const iphone = (id = "dev_p", state: "ready" | "leased" | "absent" = "ready") =>
    physicalDeviceFixture(id, state, { model: "iPhone 17", osVersion: "26.0" });

  function withIos(slots: { maxRunning: number; running?: number; atRamBudget?: boolean }) {
    return {
      ...statusFixture().capacity,
      ios: { ...statusFixture().capacity.ios, ...slots },
    };
  }

  it("picks the worker with a ready enrolled match over one with a warm simulator of the same model and more free capacity; reason and stage are warm-hit", () => {
    const simulator = view("wrk_a_sim", {
      capacity: withIos({ maxRunning: 5 }),
      devices: [deviceFixture("dev_sim", "ready")],
    });
    const enrolled = view("wrk_z_phone", {
      capacity: withIos({ maxRunning: 1 }),
      devices: [iphone()],
    });

    expect(policy.select(PHYSICAL, [simulator, enrolled])).toEqual({
      reason: "warm-hit",
      stage: "warm-hit",
      workerId: "wrk_z_phone",
    });
  });

  it("gives no pick for a physical request when no taking worker has a ready enrolled match", () => {
    const leased = view("wrk_a", { devices: [iphone("dev_p", "leased")] });
    const absent = view("wrk_b", { devices: [iphone("dev_q", "absent")] });
    const none = view("wrk_c", { devices: [deviceFixture("dev_sim", "ready")] });

    expect(policy.select(PHYSICAL, [leased, absent, none])).toBeUndefined();
  });

  it.each(["locked", "untrusted", "not-present"] as const)(
    "gives no pick for a physical request whose only ready enrolled match has presence not present (%s), and picks it when presence is present or absent",
    (reason) => {
      const read = (presence?: { present: true } | { present: false; reason: typeof reason }) =>
        view("wrk_a", {
          devices: [
            physicalDeviceFixture("dev_p", "ready", {
              model: "iPhone 17",
              osVersion: "26.0",
              ...(presence === undefined ? {} : { presence }),
            }),
          ],
        });

      expect(policy.select(PHYSICAL, [read({ present: false, reason })])).toBeUndefined();
      expect(policy.select(PHYSICAL, [read({ present: true })])?.workerId).toBe("wrk_a");
      expect(policy.select(PHYSICAL, [read()])?.workerId).toBe("wrk_a");
    },
  );

  it("picks, for a physical request, a worker with no free running slot and at its RAM budget when it holds the only ready enrolled match", () => {
    const full = view("wrk_a", {
      capacity: withIos({ atRamBudget: true, maxRunning: 0 }),
      devices: [iphone()],
    });
    const roomy = view("wrk_b", { capacity: withIos({ maxRunning: 5 }) });

    expect(policy.select(PHYSICAL, [roomy, full])).toMatchObject({ workerId: "wrk_a" });
  });

  it("drops, for a physical request, a worker that is not running, as for a virtual one", () => {
    const starting = view("wrk_a", { devices: [iphone()], health: "starting" });
    const running = view("wrk_b", { devices: [iphone("dev_q")] });

    expect(policy.select(PHYSICAL, [starting])).toBeUndefined();
    expect(policy.select(PHYSICAL, [starting, running])?.workerId).toBe("wrk_b");
  });

  it("picks, for a physical request, a worker with a ready enrolled match whose queueDepth and physicalQueueDepth are both above zero; a virtual request still drops a worker whose queueDepth is above zero", () => {
    const queued = view("wrk_a", {
      devices: [iphone(), deviceFixture("dev_sim", "ready")],
      physicalQueueDepth: 1,
      queueDepth: 1,
    } as Partial<WorkerView>);

    expect(policy.select(PHYSICAL, [queued])).toMatchObject({
      stage: "warm-hit",
      workerId: "wrk_a",
    });
    expect(policy.select(REQUEST, [queued])).toBeUndefined();
  });

  it("picks, for a physical request, a worker that idle-queue and free-slot would drop and ram-budget would demote, by warm-hit; the five stages are the ones that skip a physical request", () => {
    const blocked = view("wrk_a", {
      capacity: withIos({ atRamBudget: true, maxRunning: 0 }),
      devices: [iphone()],
      queueDepth: 2,
    });
    const roomy = view("wrk_b", { capacity: withIos({ maxRunning: 5 }) });

    expect(policy.select(PHYSICAL, [roomy, blocked])).toEqual({
      reason: "warm-hit",
      stage: "warm-hit",
      workerId: "wrk_a",
    });
    expect(policy.select(REQUEST, [roomy, view("wrk_c", { ...blocked, queueDepth: 2 })])).toEqual({
      reason: "free-capacity",
      stage: "free-capacity",
      workerId: "wrk_b",
    });
    const stages = {
      canServe,
      freeCapacity,
      freeSlot,
      healthy,
      idleQueue,
      memoryPressure,
      ramBudget,
      takesRequests,
      warmHit,
    };
    const skipped = Object.entries(stages)
      .filter(([, stage]) => (stage as { appliesToPhysical?: boolean }).appliesToPhysical === false)
      .map(([name]) => name)
      .sort();
    expect(skipped).toEqual([
      "freeCapacity",
      "freeSlot",
      "idleQueue",
      "memoryPressure",
      "ramBudget",
    ]);
  });

  it("gives a virtual request the same pick, reason and stage with and without a ready physical device of its model in the views", () => {
    const sim = view("wrk_b", {
      capacity: withIos({ maxRunning: 3 }),
      devices: [deviceFixture("dev_sim", "ready")],
    });
    const cold = view("wrk_a", { capacity: withIos({ maxRunning: 5 }) });
    const phoneOnA = view("wrk_a", { capacity: withIos({ maxRunning: 5 }), devices: [iphone()] });
    const phoneOnC = view("wrk_c", {
      capacity: withIos({ maxRunning: 9 }),
      devices: [iphone("dev_q")],
    });

    const without = policy.select(REQUEST, [cold, sim]);
    expect(without).toEqual({ reason: "warm-hit", stage: "warm-hit", workerId: "wrk_b" });
    expect(policy.select(REQUEST, [phoneOnA, sim, phoneOnC])).toEqual(without);
    expect(policy.select(REQUEST, [phoneOnA, phoneOnC])).toEqual(
      policy.select(REQUEST, [cold, view("wrk_c", { capacity: withIos({ maxRunning: 9 }) })]),
    );
  });
});

describe("the boots-under-way rank of the warm-then-free policy", () => {
  const policy = createRoutingPolicy("warm-then-free");
  const ANDROID = {
    physical: false,
    model: "Pixel 9",
    osVersion: "35",
    platform: "android" as const,
  };

  interface Spec {
    readonly slots: number;
    readonly booting?: number;
    readonly leased?: number;
    /** why: boots a worker reports on the other platform: only `global.reserved` holds them. */
    readonly elsewhere?: number;
    /** why: requests this gateway sent to the worker and has not had answered. */
    readonly unanswered?: number;
  }

  function worker(id: string, spec: Spec, platform: "ios" | "android" = "ios"): WorkerView {
    const base = statusFixture().capacity;
    const booting = spec.booting ?? 0;
    const leased = spec.leased ?? 0;
    return withUnanswered(
      spec.unanswered,
      view(id, {
        capacity: {
          ...base,
          global: {
            ...base.global,
            maxRunning: spec.slots,
            reserved: booting + (spec.elsewhere ?? 0),
            running: leased,
          },
          [platform]: {
            ...base[platform],
            maxRunning: spec.slots,
            reserved: booting,
            running: leased,
          },
        },
        catalog:
          platform === "ios"
            ? view(id).catalog
            : catalogFixture([{ models: ["Pixel 9"], platform: "android", runtimes: ["35"] }])
                .platforms,
      }),
    );
  }

  function withUnanswered(unanswered: number | undefined, base: WorkerView): WorkerView {
    return unanswered === undefined
      ? base
      : ({ ...base, unansweredBoots: unanswered } as WorkerView);
  }

  it("picks the worker with the fewest boots under way whatever its free slots, then the fewest unanswered requests, then the most free slots, then the first id", () => {
    const rows: readonly {
      readonly name: string;
      readonly workers: readonly [WorkerView, WorkerView];
      readonly request?: typeof REQUEST | typeof ANDROID;
      readonly picked: string;
      readonly stage: string;
    }[] = [
      {
        name: "3 booting beside 3 leased at equal slots",
        picked: "wrk_b",
        stage: "boots-under-way",
        workers: [
          worker("wrk_a", { booting: 3, slots: 8 }),
          worker("wrk_b", { leased: 3, slots: 8 }),
        ],
      },
      {
        name: "3 booting with more slots beside an idle worker with fewer",
        picked: "wrk_b",
        stage: "boots-under-way",
        workers: [worker("wrk_a", { booting: 3, slots: 8 }), worker("wrk_b", { slots: 4 })],
      },
      {
        name: "1 booting with 7 free beside 1 free",
        picked: "wrk_b",
        stage: "boots-under-way",
        workers: [
          worker("wrk_a", { booting: 1, slots: 8 }),
          worker("wrk_b", { leased: 1, slots: 2 }),
        ],
      },
      {
        name: "equal boots, so the free slots decide",
        picked: "wrk_a",
        stage: "free-capacity",
        workers: [
          worker("wrk_a", { booting: 1, slots: 8 }),
          worker("wrk_b", { booting: 1, slots: 4 }),
        ],
      },
      {
        name: "equal boots and slots, so the first id decides, whatever the order given",
        picked: "wrk_a",
        stage: "free-capacity",
        workers: [worker("wrk_b", { slots: 4 }), worker("wrk_a", { slots: 4 })],
      },
      {
        name: "equal boots, and the worker with fewer unanswered requests wins at fewer free slots",
        picked: "wrk_b",
        stage: "boots-under-way",
        workers: [
          worker("wrk_a", { booting: 2, slots: 8, unanswered: 2 }),
          worker("wrk_b", { booting: 2, slots: 4 }),
        ],
      },
      {
        name: "unanswered requests the worker has not reported yet count as boots",
        picked: "wrk_b",
        stage: "boots-under-way",
        workers: [
          worker("wrk_a", { slots: 8, unanswered: 3 }),
          worker("wrk_b", { booting: 2, slots: 4 }),
        ],
      },
      {
        name: "an Android request, with the boots on iOS",
        picked: "wrk_b",
        request: ANDROID,
        stage: "boots-under-way",
        workers: [
          worker("wrk_a", { elsewhere: 2, slots: 8 }, "android"),
          worker("wrk_b", { slots: 4 }, "android"),
        ],
      },
    ];

    for (const row of rows) {
      expect(policy.select(row.request ?? REQUEST, row.workers), row.name).toEqual({
        reason: "free-capacity",
        stage: row.stage,
        workerId: row.picked,
      });
    }
  });
  it("changes nothing before it: a warm match, a calm worker, a worker under its RAM budget, a free slot and a held phone each still come first", () => {
    const withCapacity = (id: string, spec: Spec, extra: Record<string, unknown>) => {
      const base = worker(id, spec);
      return { ...base, capacity: { ...base.capacity!, ...extra } } as WorkerView;
    };
    const budget = (atRamBudget: boolean) => ({
      ios: { ...worker("x", { slots: 4 }).capacity!.ios, atRamBudget },
    });
    const phone = physicalDeviceFixture("dev_p", "ready", {
      model: "iPhone 17",
      osVersion: "26.0",
    });
    const PHYSICAL = { model: "iPhone 17", physical: true as const, platform: "ios" as const };

    expect(
      policy.select(REQUEST, [
        {
          ...worker("wrk_a", { booting: 3, slots: 8 }),
          devices: [deviceFixture("dev_1", "ready")],
        },
        worker("wrk_b", { slots: 8 }),
      ]),
    ).toMatchObject({ reason: "warm-hit", workerId: "wrk_a" });
    expect(
      policy.select(REQUEST, [
        withCapacity("wrk_a", { slots: 8 }, { memoryPressure: { step: "new-devices-paused" } }),
        withCapacity("wrk_b", { booting: 2, slots: 4 }, { memoryPressure: { step: "none" } }),
      ])?.workerId,
    ).toBe("wrk_b");
    expect(
      policy.select(REQUEST, [
        withCapacity("wrk_a", { slots: 4 }, budget(true)),
        withCapacity("wrk_b", { booting: 2, slots: 4 }, budget(false)),
      ])?.workerId,
    ).toBe("wrk_b");
    const noSlot = worker("wrk_a", { slots: 0 });
    expect(
      policy.select(REQUEST, [noSlot, worker("wrk_b", { booting: 3, slots: 8 })])?.workerId,
    ).toBe("wrk_b");
    expect(policy.select(REQUEST, [noSlot])).toBeUndefined();
    expect(
      policy.select(PHYSICAL, [
        { ...worker("wrk_a", { booting: 3, slots: 4 }), devices: [phone] },
        { ...worker("wrk_b", { slots: 4 }), devices: [phone] },
      ]),
    ).toMatchObject({ workerId: "wrk_a" });
  });

  it("ranks a worker that reports a boot count below zero as a worker with none", () => {
    const negative = (slots: number) => worker("wrk_a", { elsewhere: -2, slots });

    expect(policy.select(REQUEST, [negative(8), worker("wrk_b", { slots: 4 })])?.workerId).toBe(
      "wrk_a",
    );
    expect(
      policy.select(REQUEST, [negative(4), worker("wrk_b", { booting: 1, slots: 8 })])?.workerId,
    ).toBe("wrk_a");
  });
});
