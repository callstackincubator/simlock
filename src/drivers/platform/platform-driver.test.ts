import { describe, expect, it } from "vitest";

import {
  BackendNotRunningError,
  BackendRejectedError,
  type BackendRejection,
  type Driver,
  type Platform,
} from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../ports/logging/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { createPlatformDriver } from "./platform-driver.js";
import { testBackendModule, type TestBackendModule, type TestBackendOptions } from "./testing.js";

const MODEL = { android: "Pixel 9", ios: "iPhone 16" } as const;

function backend(
  platform: Platform,
  options: Omit<TestBackendOptions, "clock" | "platform">,
): TestBackendModule {
  return testBackendModule({
    ...options,
    clock: new FakeClock(),
    fake: {
      availableOsVersions: ["18.0"],
      knownModels: [MODEL[platform]],
      ...options.fake,
    },
    platform,
  });
}

async function build(
  platform: Platform,
  modules: readonly TestBackendModule[],
  listed: readonly string[],
  extra: { readonly recorded?: readonly string[]; readonly sink?: MemoryLogSink } = {},
) {
  const clock = new FakeClock();
  const rejected: BackendRejection["payload"][] = [];
  const logger = new JsonLinesLogger({ clock, sink: extra.sink ?? new MemoryLogSink() });
  const built = await createPlatformDriver({
    clock,
    listed,
    logger,
    modules,
    onRejected: (payload) => rejected.push(payload),
    platform,
    recorded: extra.recorded ?? [],
    services: undefined,
    shared: {
      defaultModels: {},
      deviceRoot: "/devices",
      revalidateRoot: async () => {},
      virtualLeaseEnvironment: () => ({}),
    },
  });
  return { ...built, clock, rejected };
}

async function lease(driver: Driver, platform: Platform, backendId?: string) {
  const spec = await driver.resolveSpec({
    model: MODEL[platform],
    platform,
    ...(backendId === undefined ? {} : { backend: backendId }),
  });
  const device = await driver.provision(spec);
  return { ...device, physical: false as const };
}

for (const platform of ["android", "ios"] as const) {
  // why: an ordering the surface cannot force: which backends load, run or drain, and in what order the operator lists them, is read off the one platform driver on both platforms.
  describe(`the ${platform} platform driver over its backend modules`, () => {
    it("starts a backend that rejects beside one that runs: the rejection names the platform and the backend's own reason word, the other backend leases, and an enrolled phone is still listed", async () => {
      const phones = backend(platform, {
        fake: { physicalDevices: [{ ids: ["phone-a"] }] },
        id: "phones",
        parts: { physical: true, virtual: false },
      });
      const down = backend(platform, {
        id: "engine",
        rejects: () => new BackendRejectedError("engine-asleep", "the engine sleeps"),
      });
      const up = backend(platform, { default: true, id: "main" });
      phones.fake.setPhysicalPresence("phone-a", true);

      const { driver, rejections } = await build(platform, [up, down, phones], ["engine", "main"]);

      expect(rejections.map((rejection) => rejection.payload)).toEqual([
        {
          backend: "engine",
          message: "the engine sleeps",
          platform,
          reason: "engine-asleep",
        },
      ]);
      expect(driver.backends!()).toEqual(["main"]);
      expect(await driver.listAttachedPhysical()).toEqual(["phone-a"]);
      expect((await lease(driver, platform)).backend).toBe("main");
    });

    it("loads a backend that no list names only for a record that names it, and the default one always: drained they list the devices they made and make none", async () => {
      const main = backend(platform, { default: true, id: "main" });
      const engine = backend(platform, { id: "engine" });
      const old = backend(platform, { id: "old" });
      const first = await build(platform, [main, engine, old], ["engine"], { recorded: ["old"] });
      const made = await lease(first.driver, platform, "engine");

      expect({
        drained: first.driver.drainedBackends!(),
        running: first.driver.backends!(),
      }).toEqual({ drained: ["old"], running: ["engine"] });
      // why: startup deletes the idle devices of every backend this lists, so a default backend that is listed, or that no record names, is never in it.
      const fresh = () => [
        backend(platform, { default: true, id: "main" }),
        backend(platform, { id: "engine" }),
        backend(platform, { id: "old" }),
      ];
      const listedDefault = await build(platform, fresh(), ["main"], { recorded: ["main", "old"] });
      expect(listedDefault.driver.drainedBackends!()).toEqual(["old"]);
      const recordedDefault = await build(platform, fresh(), ["engine"], { recorded: ["main"] });
      expect(recordedDefault.driver.drainedBackends!()).toEqual(["main"]);
      await expect(
        first.driver.resolveSpec({ backend: "main", model: MODEL[platform], platform }),
      ).rejects.toBeInstanceOf(BackendNotRunningError);
      expect(main.started, "the default starts drained and not running").toMatchObject({
        drained: 1,
        running: 0,
      });
      expect(
        (await first.driver.listManaged()).devices.map((device) => device.backend),
        "the running backend's device is listed",
      ).toEqual(["engine"]);
      expect(made.backend).toBe("engine");

      // why: the device a backend made while the worker listed it is still its own once only a record names it: the drained backend lists it, and makes no other.
      const earlier = backend(platform, { id: "earlier" });
      const listing = await build(platform, [main, earlier], ["earlier"]);
      const kept = await lease(listing.driver, platform, "earlier");
      const draining = await build(platform, [main, earlier], [], { recorded: ["earlier"] });
      expect(draining.driver.drainedBackends!()).toEqual(["earlier"]);
      expect(
        (await draining.driver.listManaged()).devices.map((device) => device.deviceId),
        "a drained backend lists the device it made",
      ).toEqual([kept.deviceId]);
      const calls = () => earlier.fake.calls.map((call) => call.operation);
      const before = calls().filter((operation) => operation === "provision").length;
      await expect(
        draining.driver.provision({
          ...(await earlier.fake.resolveSpec({ model: MODEL[platform], platform })),
          backend: "earlier",
        }),
        "a drained backend makes none",
      ).rejects.toBeInstanceOf(BackendNotRunningError);
      expect(calls().filter((operation) => operation === "provision")).toHaveLength(before);
    });

    it("names the default backend when a record names none, and refuses a device of a backend that does not run as BackendNotRunningError without calling another", async () => {
      const main = backend(platform, { default: true, id: "main" });
      const engine = backend(platform, {
        id: "engine",
        rejects: () => new BackendRejectedError("engine-asleep", "asleep"),
      });
      const { driver } = await build(platform, [main, engine], ["main", "engine"]);
      const device = await lease(driver, platform);

      await driver.makeReady(
        { ...device, backend: undefined as never },
        {
          mode: "full",
          purpose: "prepare",
        },
      );
      await expect(
        driver.destroy({ ...device, backend: "engine" }),
        "a listed backend that is not running",
      ).rejects.toBeInstanceOf(BackendNotRunningError);
      expect(driver.defaultBackend).toBe("main");
    });

    it.each([
      ["no backend is listed", [] as string[]],
      ["the one listed backend cannot start", ["engine"]],
    ])("still lists, inspects and reclaims an enrolled phone when %s", async (_name, listed) => {
      const phones = backend(platform, {
        fake: { physicalDevices: [{ ids: ["phone-a"] }] },
        id: "phones",
        parts: { physical: true, virtual: false },
      });
      const down = backend(platform, {
        id: "engine",
        rejects: () => new BackendRejectedError("engine-asleep", "the engine sleeps"),
      });
      const main = backend(platform, { default: true, id: "main" });
      phones.fake.setPhysicalPresence("phone-a", true);
      const { driver } = await build(platform, [main, down, phones], listed);
      const device = {
        address: "phone-a",
        deviceId: "phone-a",
        driverData: {},
        enrolledApps: [],
        physical: true as const,
      };

      expect(await driver.listAttachedPhysical()).toEqual(["phone-a"]);
      expect(await driver.inspectPhysical!("phone-a")).toBeDefined();
      await expect(driver.reclaim(device, { clean: "standard" })).resolves.toBeDefined();
    });

    it("lists the devices of the backends that answer, names an id unreadable when one listing fails and logs it, and rejects with the first failure when every listing fails", async () => {
      const sink = new MemoryLogSink();
      const failing = { value: undefined as Error | undefined };
      const main = backend(platform, { default: true, id: "main" });
      const second = backend(platform, { id: "second", listFails: () => failing.value });
      const { driver } = await build(platform, [main, second], ["main", "second"], { sink });
      await lease(driver, platform, "main");

      failing.value = new Error("second cannot list");
      const partial = await driver.listManaged();
      expect(partial.devices.map((device) => device.backend)).toEqual(["main"]);
      expect(partial.unreadableBackends).toEqual(["second"]);
      expect(
        sink.records.map((record) => [record.level, record.message, record.fields?.["backend"]]),
        "one warning names the backend",
      ).toEqual([["warn", "A backend could not list its devices", "second"]]);

      const onlyFailing = await build(platform, [second], ["second"], { sink });
      await expect(onlyFailing.driver.listManaged()).rejects.toThrow("second cannot list");

      const first = backend(platform, {
        id: "first",
        listFails: () => new Error("first cannot list"),
      });
      const bothFailing = await build(platform, [first, second], ["first", "second"], { sink });
      await expect(bothFailing.driver.listManaged()).rejects.toThrow("first cannot list");
    });
  });
}

describe("components, sources and the catalog of the platform driver", () => {
  it("sends a component to the backend whose definition owns its id, the rest to the default, and refuses an owner that does not run with its own words", async () => {
    const main = backend("android", { default: true, id: "main" });
    const engine = backend("android", {
      componentPrefix: "engine-",
      id: "engine",
      unknownComponent: true,
    });
    const unlisted = await build("android", [main, engine], ["main"]);
    const listed = await build("android", [main, engine], ["main", "engine"]);

    expect(listed.driver.componentServes!("engine-34")).toEqual({
      backend: "engine",
      osVersion: "34",
    });
    expect(listed.driver.componentServes!("34")).toEqual({ osVersion: "34" });
    expect((await listed.driver.listComponents()).map((component) => component.version)).toContain(
      "18.0",
    );
    expect(
      (await listed.driver.findComponent("18.0"))?.serves.backend,
      "the rest to the default",
    ).toBe("main");
    await expect(
      unlisted.driver.findComponent("engine-34"),
      "an owner the worker does not list answers in its own words",
    ).rejects.toThrow("Unknown component engine-34");
  });
});

const INSTALL = { onProgress: () => {}, signal: new AbortController().signal };

describe("a backend whose engine stops under one verb", () => {
  const stopped = () => new BackendRejectedError("engine-asleep", "the engine sleeps");

  async function engineOver(verbFails: () => Error | undefined) {
    const main = backend("android", { default: true, id: "main" });
    const engine = backend("android", { componentPrefix: "engine-", id: "engine", verbFails });
    return build("android", [main, engine], ["main", "engine"]);
  }

  it.each([
    [
      "resolveSpec",
      (driver: Driver) =>
        driver.resolveSpec({ backend: "engine", model: "Pixel 9", platform: "android" }),
    ],
    [
      "provision",
      async (driver: Driver) =>
        driver.provision({
          ...(await driver.resolveSpec({ model: "Pixel 9", platform: "android" })),
          backend: "engine",
        }),
    ],
    ["findComponent", (driver: Driver) => driver.findComponent("engine-18.0")],
    ["installComponent", (driver: Driver) => driver.installComponent("engine-18.0", INSTALL)],
  ])(
    "%s answers BackendNotRunningError and takes the backend out of service, the platform's other backend going on",
    async (_verb, run) => {
      const failure = { value: undefined as Error | undefined };
      const { driver } = await engineOver(() => failure.value);
      failure.value = stopped();

      await expect(run(driver)).rejects.toBeInstanceOf(BackendNotRunningError);

      expect(driver.backends!()).toEqual(["main"]);
      expect((await lease(driver, "android", "main")).backend).toBe("main");
    },
  );

  it("refuses a component of a listed backend whose engine is down as not running, and one of a backend the worker does not list in the backend's own words", async () => {
    const down = () => new BackendRejectedError("engine-unreachable", "the engine does not answer");
    const make = () => [
      backend("android", { default: true, id: "main" }),
      backend("android", {
        componentPrefix: "engine-",
        engineDown: down,
        id: "engine",
        unknownComponent: true,
      }),
    ];
    const listed = await build("android", make(), ["main", "engine"]);
    const unlisted = await build("android", make(), ["main"]);

    await expect(listed.driver.findComponent("engine-18.0")).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    await expect(listed.driver.installComponent("engine-18.0", INSTALL)).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    await expect(unlisted.driver.findComponent("engine-18.0")).rejects.toThrow(
      "Unknown component engine-18.0",
    );
    await expect(unlisted.driver.installComponent("engine-18.0", INSTALL)).rejects.toThrow(
      "Unknown component engine-18.0",
    );
  });

  it("rejects a listing with the first failure when one backend's listing errors while another's engine stops, never an empty answer", async () => {
    const main = backend("android", {
      default: true,
      id: "main",
      listFails: () => new Error("main cannot list"),
    });
    const engine = backend("android", { id: "engine", listFails: stopped });
    const { driver } = await build("android", [main, engine], ["main", "engine"]);

    await expect(driver.listManaged()).rejects.toThrow("main cannot list");
  });
});

describe("the sources of a platform driver over several backends", () => {
  const make = (ownsSource: (id: string) => boolean = () => false) => {
    const main = backend("android", { default: true, id: "main", ownsSource });
    const other = backend("android", { id: "other", ownsSource: (id) => id.startsWith("other_") });
    return { main, other };
  };

  it("destroys a source on the backend that says it made it, and refuses one that none claims", async () => {
    const { main, other } = make((id) => id.startsWith("main_"));
    const { driver } = await build("android", [main, other], ["main", "other"]);

    await driver.destroySource("other_1");
    await driver.destroySource("main_1");

    expect(other.fake.calls.map((call) => [call.operation, call.arguments])).toEqual([
      ["destroySource", ["other_1"]],
    ]);
    expect(main.fake.calls.map((call) => [call.operation, call.arguments])).toEqual([
      ["destroySource", ["main_1"]],
    ]);
    await expect(driver.destroySource("stray_1")).rejects.toThrow("holds the source stray_1");
  });

  it("destroys a leftover source no backend claims by id through the backend that lists it, and no other", async () => {
    const { main, other } = make((id) => id.startsWith("main_"));
    other.fake.setSources([
      { id: "left-behind", kind: "seed", model: "unknown", orphan: true, osVersion: "unknown" },
    ]);
    const { driver } = await build("android", [main, other], ["main", "other"]);

    await driver.destroySource("left-behind");

    expect(other.fake.calls.map((call) => call.operation)).toContain("destroySource");
    expect(main.fake.calls.map((call) => call.operation)).not.toContain("destroySource");
  });

  it("leaves a registered backend that this worker neither lists nor records out of its sources, so listing and destroying go on", async () => {
    const { main, other } = make((id) => id.startsWith("main_"));
    const idle = backend("android", { id: "idle" });
    const { driver } = await build("android", [main, other, idle], ["main"]);

    await expect(driver.listSources()).resolves.toEqual([]);
    await driver.destroySource("main_1");

    expect(main.fake.calls.map((call) => call.operation)).toEqual(["listSources", "destroySource"]);
    expect(other.fake.calls).toEqual([]);
    expect(idle.fake.calls).toEqual([]);
  });
});

describe("the components and the stop of a platform driver", () => {
  it("writes the backend's id on every component a backend lists, finds or installs, whatever the backend wrote, so the removal check counts that backend's devices", async () => {
    const wrote = { "18.0": { osVersion: "18.0" } };
    const main = backend("android", {
      default: true,
      fake: { componentServes: wrote },
      id: "main",
    });
    const engine = backend("android", {
      componentPrefix: "engine-",
      fake: { componentServes: wrote },
      id: "engine",
    });
    const { driver } = await build("android", [main, engine], ["main", "engine"]);

    const installed = await driver.installComponent("engine-18.0", INSTALL);
    const found = await driver.findComponent("engine-18.0");
    const listed = await driver.listComponents();
    const listedOne = await driver.listComponents({ component: "engine-18.0" });

    expect(installed.serves.backend).toBe("engine");
    expect(found?.serves.backend).toBe("engine");
    expect(listedOne).not.toEqual([]);
    expect(listedOne.every((component) => component.serves.backend === "engine")).toBe(true);
    expect(listed.map((component) => [component.version, component.serves.backend]).sort()).toEqual(
      expect.arrayContaining([["18.0", "engine"]]),
    );
    expect(listed.every((component) => component.serves.backend !== undefined)).toBe(true);
  });

  it("keeps the listed default backend running when only the check of its drained twin fails", async () => {
    // why: both run once an engine that was down at the start comes back, and each is checked every 30 s on its own.
    let checks = 0;
    const main = backend("android", {
      checkFails: () => {
        checks += 1;
        return checks === 2 ? new BackendRejectedError("engine-unreachable", "down") : undefined;
      },
      default: true,
      id: "main",
    });
    const { clock, driver, rejected } = await build("android", [main], ["main"]);

    await advanceUntil(clock, () => checks >= 2, { stepMs: 30_000, withinMs: 30_000 });

    expect(rejected).toEqual([]);
    await expect(lease(driver, "android")).resolves.toMatchObject({ backend: "main" });
  });

  it("offers seeds once a backend that keeps them starts at a later check, as when it had run from the start", async () => {
    let up = false;
    const ensured: string[] = [];
    const seeding = backend("android", {
      default: true,
      engineDown: () => (up ? undefined : new BackendRejectedError("sdk-incomplete", "no SDK")),
      id: "main",
      seeds: {
        ensure: async () => {
          ensured.push("main");
          return { leases: 0, settled: false, sourceId: "seed-1" };
        },
        needsMake: async () => true,
        settle: async () => ({ settled: true }) as never,
        settlesEarly: true,
      },
    });
    const { clock, driver } = await build("android", [seeding], ["main"]);
    expect(driver.ensureSeed).toBeUndefined();

    up = true;
    await advanceUntil(clock, () => driver.ensureSeed !== undefined, {
      stepMs: 30_000,
      withinMs: 60_000,
    });

    expect(driver.settlesSeedsEarly).toBe(true);
    expect(driver.settleSeed).toBeDefined();
    const spec = await driver.resolveSpec({ model: MODEL.android, platform: "android" });
    await expect(driver.needsSeedMake!(spec)).resolves.toBe(true);
    await driver.ensureSeed!(spec);
    expect(ensured).toEqual(["main"]);
  });

  it("hands a component's lookup and its size question to the owning backend with the caller's signal, so a slow read of a vendor's list can be ended", async () => {
    const seen: unknown[] = [];
    const main = backend("ios", { default: true, id: "main" });
    const spied: TestBackendModule = {
      ...main,
      open: (services) => {
        const opened = main.open(services);
        const spy = async () => {
          const started = await opened.start();
          const components = started.virtual!.components!;
          return {
            ...started,
            virtual: {
              ...started.virtual!,
              components: {
                ...components,
                find: async (...args: Parameters<typeof components.find>) => {
                  seen.push(["find", ...args]);
                  return components.find(...args);
                },
                footprint: async (...args: Parameters<typeof components.footprint>) => {
                  seen.push(["footprint", ...args]);
                  return components.footprint(...args);
                },
              },
            },
          };
        };
        return { ...opened, start: spy };
      },
    };
    const { driver } = await build("ios", [spied], ["main"]);
    const options = { signal: new AbortController().signal };

    await driver.findComponent("18.0", options);
    await driver.componentFootprint("18.0", options);

    expect(seen).toEqual([
      ["find", "18.0", options],
      ["footprint", "18.0", options],
    ]);
  });

  it("offers what the default backend could install, also where the worker does not list it, and nothing of another backend", async () => {
    const offer = (version: string) => ({
      components: [{ bytes: 1, estimated: false, version }],
    });
    for (const listed of [["main", "engine"], ["engine"]]) {
      const main = backend("android", {
        default: true,
        fake: { offer: offer("36") },
        id: "main",
      });
      const engine = backend("android", {
        componentPrefix: "engine-",
        fake: { offer: offer("engine-36") },
        id: "engine",
      });
      const { driver } = await build("android", [main, engine], listed);

      expect(
        await driver.availableComponents({ signal: new AbortController().signal }),
        listed.join(),
      ).toMatchObject(offer("36"));
    }
  });

  it("disposes every backend it started, the default one started drained beside its listed twin too", async () => {
    const main = backend("android", { default: true, id: "main" });
    const engine = backend("android", { id: "engine" });
    const { driver } = await build("android", [main, engine], ["main", "engine"], {
      recorded: ["main"],
    });

    await driver.dispose!();

    expect(main.started).toMatchObject({ disposed: main.started.running + main.started.drained });
    expect(main.started.disposed).toBeGreaterThan(0);
    expect(engine.started.disposed).toBe(engine.started.running);
  });
});
