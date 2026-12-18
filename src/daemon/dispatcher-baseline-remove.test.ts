import { describe, expect, it } from "vitest";
import type { StateDatabase } from "../state/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

/** why: #1207 writes a device's baseline at provision; until then a test writes the registry rows a remove reads. */
function seedBaselineRows(state: StateDatabase): void {
  const { database } = state;
  const spec = ["ios", "iPhone 17 Pro", "26.5", "full"];
  for (const [name, sourceId] of [
    ["login", "src-login"],
    ["checkout", "src-checkout"],
    ["busy", "src-busy"],
  ] as const) {
    database
      .prepare(
        "INSERT INTO baselines (name, version, platform, model, os_version, mode, saved_at, source_id) VALUES (?, 1, ?, ?, ?, ?, '2026-11-02T13:40:00.000Z', ?)",
      )
      .run(name, ...spec, sourceId);
  }
  for (const [id, fakeId, deviceState, baseline] of [
    ["dev_idle", "fake-ios-1", "shutdown", "checkout"],
    ["dev_idle_b", "fake-ios-4", "shutdown", "checkout"],
    ["dev_leased", "fake-ios-2", "leased", "busy"],
    ["dev_quarantined", "fake-ios-3", "quarantined", "login"],
  ] as const) {
    database
      .prepare(
        "INSERT INTO devices (id, platform, physical, driver_device_id, state, model, os_version, mode, created_at, baseline_name, baseline_version) VALUES (?, 'ios', 0, ?, ?, 'iPhone 17 Pro', '26.5', 'full', 1, ?, 1)",
      )
      .run(id, fakeId, deviceState, baseline);
    database
      .prepare("INSERT INTO fake_device_data (device_id, fake_device_id) VALUES (?, ?)")
      .run(id, fakeId);
  }
  database
    .prepare(
      "INSERT INTO leases (id, device_id, requester_id, owner_id, granted_at, ttl_ms, ttl_deadline, last_renewed_at, id_chosen_by_requester) VALUES ('lse_busy', 'dev_leased', 'tok_a', 'tok_a', 1, 3600000, 3600001, 1, 0)",
    )
    .run();
}

describe("Dispatcher: baseline.remove", () => {
  it("removes an unused baseline with its source and the idle devices made from it, refuses one a lease uses, an unknown name and an agent", async () => {
    const { dispatcher, driver, engine, registry } = await buildDispatcher({
      seedState: seedBaselineRows,
    });
    const spec = {
      model: "iPhone 17 Pro",
      osVersion: "26.5",
      physical: false,
      platform: "ios",
    } as const;
    for (let count = 0; count < 4; count += 1) await driver.provision(spec);
    driver.setSources(
      ["login", "checkout", "busy"].map((name) => ({
        id: `src-${name}`,
        kind: "baseline" as const,
        model: "iPhone 17 Pro",
        osVersion: "26.5",
      })),
    );
    const admin = session({ role: "admin" });
    const refused = async (name: string, caller: DispatchSession): Promise<unknown> =>
      dispatcher.dispatch("baseline.remove", { name }, caller).then(
        () => undefined,
        (rejected: unknown) => rejected,
      );
    const listed = async (): Promise<string[]> =>
      (await dispatcher.dispatch("baseline.list", {}, admin)).baselines.map(({ name }) => name);

    expect(await refused("login", session({ role: "agent" }))).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await refused("nothere", admin)).toMatchObject({
      code: "UNKNOWN_BASELINE",
      details: { name: "nothere" },
      message: 'no baseline named "nothere" on this worker',
    });
    expect(await refused("Checkout", admin)).toMatchObject({ code: "BAD_REQUEST" });
    expect(await refused("busy", admin)).toMatchObject({
      code: "BASELINE_IN_USE",
      details: { leaseId: "lse_busy", name: "busy" },
      message: "baseline busy is in use by lease lse_busy",
    });
    expect(await listed()).toEqual(["busy", "checkout", "login"]);

    expect(await dispatcher.dispatch("baseline.remove", { name: "login" }, admin)).toEqual({
      deletedDevices: [],
      name: "login",
      versions: [1],
    });
    expect(engine.claimReader.isClaimed("dev_quarantined")).toBe(false);
    // why: the first idle device's destroy throws; the second must still be disposed and no cleanup claim left held.
    driver.failOn("destroy", 1, new Error("destroy failed"));
    await expect(
      dispatcher.dispatch("baseline.remove", { name: "checkout" }, admin),
    ).rejects.toThrow("destroy failed");
    expect(engine.claimReader.isClaimed("dev_idle")).toBe(false);
    expect(engine.claimReader.isClaimed("dev_idle_b")).toBe(false);
    expect(registry.snapshot.devices.map((device) => [device.id, device.state])).toContainEqual([
      "dev_idle_b",
      "deleted",
    ]);
    expect(await listed()).toEqual(["busy", "checkout"]);
    expect(await dispatcher.dispatch("baseline.remove", { name: "checkout" }, admin)).toEqual({
      deletedDevices: ["dev_idle"],
      name: "checkout",
      versions: [1],
    });

    expect(await listed()).toEqual(["busy"]);
    expect((await driver.listSources()).map((source) => source.id)).toEqual(["src-busy"]);
    expect(registry.snapshot.devices.map((device) => [device.id, device.state])).toEqual([
      ["dev_idle", "deleted"],
      ["dev_idle_b", "deleted"],
      ["dev_leased", "leased"],
      ["dev_quarantined", "quarantined"],
    ]);
  });
});

describe("Dispatcher: doctor baseline sources", () => {
  it("lists a baseline's source with its name and version, a ready baseline source no row names as an orphan only doctor --purge-orphans deletes, and finds a stale baseline", async () => {
    const { dispatcher, driver, eventBus, registry } = await buildDispatcher();
    const admin = session({ role: "admin" });
    const grant = await dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session(),
    );
    const held = registry.snapshot.virtualDevices.find((device) => device.id === grant.device.id);
    driver.writeDeviceFile(held?.driverDeviceId ?? "", "data/state", "abc");
    await dispatcher.dispatch(
      "baseline.save",
      { leaseId: grant.lease.id, name: "checkout" },
      admin,
    );
    const [named] = await driver.listSources();
    const unnamed = {
      id: "left-over",
      kind: "baseline",
      model: "iPhone 17 Pro",
      osVersion: "26.5",
    } as const;
    driver.setSources([named as NonNullable<typeof named>, unnamed]);

    const listed = await dispatcher.dispatch("doctor.run", {}, admin);
    expect(listed.findings).toEqual([]);
    expect(listed.sources).toEqual([
      {
        baselineName: "checkout",
        baselineVersion: 1,
        kind: "baseline",
        model: "iPhone 17 Pro",
        osVersion: "26.5",
        platform: "ios",
        sizeBytes: 3,
      },
      {
        kind: "baseline",
        model: "iPhone 17 Pro",
        orphan: true,
        osVersion: "26.5",
        platform: "ios",
      },
    ]);
    expect((await driver.listSources()).map((source) => source.id)).toContain("left-over");

    const purged = await dispatcher.dispatch("doctor.run", { purgeOrphans: true }, admin);
    expect(purged.sources.map((source) => source.orphan)).toEqual([undefined]);
    expect((await driver.listSources()).map((source) => source.id)).not.toContain("left-over");

    const reason = "runtime com.apple.CoreSimulator.SimRuntime.iOS-26-5 is not installed";
    driver.setSources([{ ...(named as NonNullable<typeof named>), staleReason: reason }]);
    await dispatcher.dispatch("doctor.run", {}, admin);
    expect(
      eventBus
        .replay()
        .filter((envelope) => envelope.event === "baseline.stale")
        .map((envelope) => envelope.payload),
    ).toEqual([{ name: "checkout", reason, version: 1 }]);
  });
});

type CopyStart = "before the remove" | "in the pass the remove's own delete starts";

/** why: a warm pool that learned the baseline is copying it when the operator removes it; what is left of the baseline once the pool has nothing in flight. */
async function removeWhileThePoolCopies(start: CopyStart) {
  const clock = new FakeClock(1_000);
  const { dispatcher, driver, engine, registry } = await buildDispatcher({
    clock,
    driverOptions: {
      knownModels: ["iPhone 17"],
      // why: iOS copies a source and deletes it in turns, so a copy under way when the remove deletes the source is made first (#2607); the fake's delete outlasts its copy to the same end.
      latencyMs: { destroySource: 10_000, provision: 5_000 },
    },
    warmPool: { baselineLearnAfter: 1, enabled: true, refillDelayMs: 0 },
  });
  await engine.convergeRunningCapacity();
  const admin = session({ role: "admin" });
  const settled = async <Result>(pending: Promise<Result>): Promise<Result> => {
    await advanceUntil(clock, pending, { stepMs: 1_000, withinMs: 120_000 });
    return pending;
  };
  const copies = () =>
    registry.snapshot.virtualDevices
      .filter((device) => device.spec.baseline?.name === "bl1" && device.state !== "deleted")
      .map((device) => device.state);
  const learned = async () =>
    (await dispatcher.dispatch("status.get", {}, admin)).warmPool?.targets.filter(
      (target) => target.baseline === "bl1",
    );

  const first = await settled(
    dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17", osVersion: "26.5", platform: "ios" },
      session(),
    ),
  );
  await settled(
    dispatcher.dispatch("baseline.save", { leaseId: first.lease.id, name: "bl1" }, admin),
  );
  const copy = await settled(
    dispatcher.dispatch("lease.request", { baseline: "bl1", platform: "ios" }, session()),
  );
  await settled(dispatcher.dispatch("lease.release", { leaseId: copy.lease.id }, session()));
  if (start === "in the pass the remove's own delete starts") {
    await advanceUntil(clock, () => copies().join() === "ready", {
      stepMs: 1_000,
      withinMs: 60_000,
    });
  }
  const before = await learned();
  const copiesBefore = copies();

  const removed = await settled(dispatcher.dispatch("baseline.remove", { name: "bl1" }, admin));
  await settled(engine.settle());
  const listed = await dispatcher.dispatch("baseline.list", {}, admin);
  const recorded = new Set(
    registry.snapshot.virtualDevices
      .filter((device) => device.state !== "deleted")
      .map((device) => device.driverDeviceId),
  );
  return {
    before,
    copiesBefore,
    copiesLeft: copies(),
    // why: a copy the driver made that no record names is one nothing will ever delete.
    unrecordedOnDriver: (await driver.listManaged()).devices
      .map((device) => device.deviceId)
      .filter((deviceId) => !recorded.has(deviceId)),
    learnedLeft: await learned(),
    listed: listed.baselines.map((baseline) => baseline.name),
    removed: removed.versions,
  };
}

describe("Dispatcher: baseline.remove while the warm pool copies the baseline", () => {
  it("leaves no copy of the removed baseline and no learned kind of it once the pool settles, whether the pool's copy began before the remove or in the pass the remove's own delete starts", async () => {
    expect({
      "before the remove": await removeWhileThePoolCopies("before the remove"),
      "in the pass the remove's own delete starts": await removeWhileThePoolCopies(
        "in the pass the remove's own delete starts",
      ),
    }).toEqual({
      "before the remove": {
        // why: the release's pass is already making the next copy, which has no record yet.
        copiesBefore: [],
        before: [
          {
            baseline: "bl1",
            booting: 1,
            count: 1,
            mode: "full",
            model: "iPhone 17",
            origin: "learned",
            osVersion: "26.5",
            platform: "ios",
            ready: 0,
          },
        ],
        copiesLeft: [],
        learnedLeft: [],
        listed: [],
        removed: [1],
        unrecordedOnDriver: [],
      },
      "in the pass the remove's own delete starts": {
        copiesBefore: ["ready"],
        before: [
          {
            baseline: "bl1",
            booting: 0,
            count: 1,
            mode: "full",
            model: "iPhone 17",
            origin: "learned",
            osVersion: "26.5",
            platform: "ios",
            ready: 1,
          },
        ],
        copiesLeft: [],
        learnedLeft: [],
        listed: [],
        removed: [1],
        unrecordedOnDriver: [],
      },
    });
  });
});

describe("Dispatcher: baseline.save while the warm pool copies the baseline", () => {
  it("deletes the pool's copy of the replaced version once it is made, and the baseline list holds only the newest", async () => {
    const clock = new FakeClock(1_000);
    const { dispatcher, engine, registry } = await buildDispatcher({
      clock,
      driverOptions: { knownModels: ["iPhone 17"], latencyMs: { provision: 5_000 } },
      warmPool: { baselineLearnAfter: 1, enabled: true, refillDelayMs: 0 },
    });
    await engine.convergeRunningCapacity();
    const admin = session({ role: "admin" });
    const settled = async <Result>(pending: Promise<Result>): Promise<Result> => {
      await advanceUntil(clock, pending, { stepMs: 1_000, withinMs: 120_000 });
      return pending;
    };
    const save = async (): Promise<void> => {
      const held = await settled(
        dispatcher.dispatch(
          "lease.request",
          { model: "iPhone 17", osVersion: "26.5", platform: "ios" },
          session(),
        ),
      );
      await settled(
        dispatcher.dispatch("baseline.save", { leaseId: held.lease.id, name: "bl1" }, admin),
      );
    };
    await save();
    const copy = await settled(
      dispatcher.dispatch("lease.request", { baseline: "bl1", platform: "ios" }, session()),
    );
    await settled(dispatcher.dispatch("lease.release", { leaseId: copy.lease.id }, session()));
    await save();
    await settled(engine.settle());

    expect(
      registry.snapshot.virtualDevices
        .filter((device) => device.spec.baseline !== undefined && device.state !== "deleted")
        .map((device) => device.spec.baseline?.version),
    ).not.toContain(1);
    expect(
      (await dispatcher.dispatch("baseline.list", {}, admin)).baselines.map(
        ({ version }) => version,
      ),
    ).toEqual([2]);
  });
});

type Copier = "the warm pool" | "a lease request";

/** why: a copy of a baseline is being made when the operator removes the baseline and saves one of the same name again; the states of every copy of the name afterwards, which the remove must neither refuse nor leave to be granted as the new version 1. */
async function removeAndSaveAgainWhileACopyIsMade(copier: Copier, failDelete = false) {
  const clock = new FakeClock(1_000);
  const { dispatcher, driver, engine, registry } = await buildDispatcher({
    clock,
    driverOptions: {
      knownModels: ["iPhone 17"],
      latencyMs: { destroySource: 10_000, makeReady: 40_000, provision: 5_000 },
    },
    warmPool: {
      baselineLearnAfter: 1,
      enabled: copier === "the warm pool",
      refillDelayMs: 0,
    },
  });
  await engine.convergeRunningCapacity();
  const admin = session({ role: "admin" });
  const settled = async <Result>(pending: Promise<Result>): Promise<Result> => {
    await advanceUntil(clock, pending, { stepMs: 1_000, withinMs: 900_000 });
    return pending;
  };
  const plain = (principal: string) =>
    settled(
      dispatcher.dispatch(
        "lease.request",
        { model: "iPhone 17", osVersion: "26.5", platform: "ios", ttlMs: 3_600_000 },
        session({ principal }),
      ),
    );
  const save = async (held: Awaited<ReturnType<typeof plain>>): Promise<void> => {
    await settled(
      dispatcher.dispatch("baseline.save", { leaseId: held.lease.id, name: "bl1" }, admin),
    );
  };
  const copies = () =>
    registry.snapshot.virtualDevices.filter((device) => device.spec.baseline?.name === "bl1");

  await save(await plain("tok_first"));
  const held = await plain("tok_held");
  let granted: Promise<unknown> | undefined;
  if (copier === "the warm pool") {
    const copy = await settled(
      dispatcher.dispatch("lease.request", { baseline: "bl1", platform: "ios" }, session()),
    );
    await settled(dispatcher.dispatch("lease.release", { leaseId: copy.lease.id }, session()));
  } else {
    granted = dispatcher.dispatch("lease.request", { baseline: "bl1", platform: "ios" }, session());
  }
  await advanceUntil(clock, () => copies().some((device) => device.state !== "deleted"), {
    stepMs: 1_000,
    withinMs: 600_000,
  });

  if (failDelete) {
    // why: the next shutdown is the delete of the removed source's copy, which nothing retries for a lease request.
    const shutdowns = driver.calls.filter((call) => call.operation === "shutdown").length;
    driver.failOn("shutdown", shutdowns + 1, new Error("shutdown failed"));
  }
  const removed = await settled(dispatcher.dispatch("baseline.remove", { name: "bl1" }, admin));
  await save(held);
  if (granted !== undefined) await settled(granted);
  await settled(engine.settle());
  return {
    copies: copies()
      .map((device) => device.state)
      .sort(),
    removed: removed.versions,
  };
}

describe("Dispatcher: baseline.remove then baseline.save while a copy of the baseline is made", () => {
  it("answers the remove, and deletes the copy of the removed source instead of keeping it for the new version 1, whether the warm pool or a lease request made it", async () => {
    expect({
      "a lease request": await removeAndSaveAgainWhileACopyIsMade("a lease request"),
      "a lease request whose delete of the copy fails": await removeAndSaveAgainWhileACopyIsMade(
        "a lease request",
        true,
      ),
      "the warm pool": await removeAndSaveAgainWhileACopyIsMade("the warm pool"),
    }).toEqual({
      "a lease request": { copies: ["deleted", "leased"], removed: [1] },
      // why: the copy whose delete failed stays shut down and is never booted or granted, and the request is granted a copy made from the new source instead.
      "a lease request whose delete of the copy fails": {
        copies: ["leased", "shutdown"],
        removed: [1],
      },
      // why: the first copy, leased and released to teach the pool the kind, is the other deleted one.
      "the warm pool": { copies: ["deleted", "deleted"], removed: [1] },
    });
  });
});
