import { describe, expect, it } from "vitest";
import {
  BackendNotRunningError,
  BackendRejectedError,
  type BackendModule,
  type DriverReality,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { FakeInputFactory } from "../../driver-api/io/input/testing.js";
import { FakeDeviceTcp } from "../../driver-api/io/tcp/testing.js";
import type { ScreenCapture } from "../../driver-api/io/screen/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { createPlatformDriver, type PlatformDriverShared } from "./platform-driver.js";
import { testBackendModule, type TestBackendOptions } from "./testing.js";

type FakeOptions = ConstructorParameters<typeof FakeDriver>[0];

const SCREEN = { bitrateKbps: 1000, fps: 30, maxDimension: 1080 };
const DOWN = new BackendRejectedError("engine-unreachable", "the engine does not answer");

function spec(backend: string): VirtualSpec {
  return { backend, model: "Pixel 8", osVersion: "14", physical: false, platform: "android" };
}

function withoutBackend({ backend: _backend, ...rest }: VirtualSpec): VirtualSpec {
  return rest;
}

function reality(deviceId: string): DriverReality {
  return {
    devices: [{ address: "", deviceId, driverData: {}, runState: "running" }],
    processes: [],
  };
}

/** why: the platform's own services, given by the test: its root, and a passthrough that names no device. */
const shared: PlatformDriverShared = {
  defaultModels: {},
  deviceRoot: "/devices/android",
  passthrough: async () => ({ args: [], command: "platform", env: {} }),
  revalidateRoot: async () => undefined,
  virtualLeaseEnvironment: () => ({}),
};

async function rig() {
  const clock = new FakeClock();
  const screens: string[] = [];
  const channels = (name: string): Partial<FakeOptions> => ({
    deviceTcp: new FakeDeviceTcp(),
    input: new FakeInputFactory({ height: 2400, orientation: "portrait", width: 1080 }),
    passthrough: () => ({ args: [], command: name, env: {} }),
    screenCapture: {
      open: async (device) => {
        screens.push(`${name}:${device.deviceId}`);
        return { body: new ReadableStream<Uint8Array>(), close: async () => undefined };
      },
      unavailable: async () => undefined,
    } satisfies ScreenCapture,
  });
  const module = (
    id: string,
    estimate: number,
    extra: Partial<TestBackendOptions> = {},
    fake: Partial<FakeOptions> = {},
  ) =>
    testBackendModule({
      clock,
      fake: {
        availableOsVersions: ["14"],
        estimateMs: { provision: estimate },
        leaseEnvironment: { WHO: id },
        ...channels(id),
        ...fake,
      },
      id,
      platform: "android",
      ...extra,
    });
  const phones = module(
    "phones",
    33,
    { parts: { physical: true, virtual: false } },
    { physicalDevices: [{ ids: ["R58M123ABC"] }] },
  );
  const avd = module("avd", 11, { default: true, deviceNoun: "an avd device", imageTags: true });
  const other = module("fake", 22, { deviceNoun: "a fake device" });
  const old = module("old", 44);
  const redroid = module("redroid", 55, { engineDown: () => DOWN });
  const down = module("down", 66, { engineDown: () => DOWN });
  const built = await createPlatformDriver({
    clock,
    listed: ["avd", "fake", "redroid"],
    modules: [avd, phones, other, redroid, old, down],
    platform: "android",
    recorded: ["old", "down"],
    services: undefined,
    shared,
  });
  const operations = (own: { readonly fake: FakeDriver }) =>
    own.fake.calls.map((call) => call.operation);
  return { avd, clock, driver: built.driver, old, operations, other, phones, screens };
}

// why: an ordering the surface cannot force: which backend answers each verb, in whatever order the operator lists them, is read off the call logs of the fakes behind the one platform driver.
describe("the platform driver routes the verbs of Android", () => {
  it("sends every virtual verb of a device (screen, input, device TCP and passthrough too) to the backend its spec names, every phone verb to the physical backend, and a device of a backend not running is never sent anywhere", async () => {
    const { avd, driver, old, operations, other, phones, screens } = await rig();
    const lifecycle = [
      "resolveSpec",
      "provision",
      "makeReady",
      "saveSource",
      "shutdown",
      "destroy",
    ] as const;

    for (const [id, own, estimate] of [
      ["avd", avd, 11],
      ["fake", other, 22],
    ] as const) {
      await driver.resolveSpec({
        backend: id,
        model: "Pixel 8",
        osVersion: "14",
        platform: "android",
      });
      const made = await driver.provision(spec(id));
      const device: VirtualDriverDevice = { ...made, backend: id, physical: false };
      await driver.makeReady(device, { mode: "full", purpose: "prepare" });
      await driver.saveSource(device);
      await driver.shutdown(device);
      await driver.destroy(device);

      expect(operations(own)).toEqual(lifecycle);
      expect(driver.leaseEnvironment(device)).toEqual({ WHO: id });
      expect(driver.estimate({ operation: "provision" }, spec(id))).toBe(estimate);

      const signal = new AbortController().signal;
      await driver.screenCapture!.open(device, SCREEN, signal);
      await driver.input!.open(device, signal);
      await driver.deviceTcp!.reverse(device, 8081, signal);
      expect(screens.at(-1)).toBe(`${id}:${device.deviceId}`);
      expect((own.fake.input as FakeInputFactory).opens).toBe(1);
      expect((own.fake.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
      expect(driver.deviceTcp!.supports(device)).toBe(true);
      expect((await driver.passthrough!("adb", device, [])).command).toBe(id);
    }
    expect(operations(avd)).toEqual(lifecycle);
    expect(operations(other)).toEqual(lifecycle);

    await driver.listPresentPhysical([{ driverDeviceId: "R58M123ABC" }]);
    await driver.inspectPhysical("R58M123ABC");
    expect(operations(phones)).toEqual(["listPresentPhysical", "inspectPhysical"]);

    const phone: PhysicalDriverDevice = {
      address: "",
      deviceId: "R58M123ABC",
      driverData: {},
      enrolledApps: [],
      physical: true,
    };
    const signal = new AbortController().signal;
    await driver.screenCapture!.open(phone, SCREEN, signal);
    await driver.input!.open(phone, signal);
    await driver.deviceTcp!.reverse(phone, 8081, signal);
    expect(screens.at(-1)).toBe("phones:R58M123ABC");
    expect((phones.fake.input as FakeInputFactory).opens).toBe(1);
    expect((phones.fake.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
    expect((await driver.passthrough!("adb", phone, [])).command).toBe("phones");
    expect((await driver.passthrough!("adb", undefined, [])).command).toBe("platform");
    await driver.reclaim(phone, { clean: "standard" });

    const stranded: VirtualDriverDevice = {
      address: "",
      backend: "redroid",
      deviceId: "redroid-0123456789ab",
      driverData: {},
      physical: false,
    };
    await expect(driver.shutdown(stranded)).rejects.toBeInstanceOf(BackendNotRunningError);
    await expect(driver.destroy(stranded)).rejects.toMatchObject({ backend: "redroid" });
    await expect(
      driver.resolveSpec({ backend: "redroid", model: "Pixel 8", platform: "android" }),
    ).rejects.toBeInstanceOf(BackendNotRunningError);
    await expect(driver.screenCapture!.open(stranded, SCREEN, signal)).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    await expect(driver.input!.open(stranded, signal)).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    await expect(driver.deviceTcp!.reverse(stranded, 8081, signal)).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    await expect(driver.passthrough!("adb", stranded, [])).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
    expect(operations(avd)).toEqual(lifecycle);
    expect(operations(phones)).toEqual(["listPresentPhysical", "inspectPhysical", "reclaim"]);
    expect(driver.deviceTcp!.supports(stranded)).toBe(false);

    const drained: VirtualDriverDevice = {
      ...(await old.fake.provision(spec("old"))),
      backend: "old",
      physical: false,
    };
    expect(driver.leaseEnvironment(drained)).toEqual({ WHO: "old" });
    expect(driver.deviceTcp!.supports(drained)).toBe(true);
    await driver.screenCapture!.open(drained, SCREEN, signal);
    await driver.input!.open(drained, signal);
    await driver.deviceTcp!.reverse(drained, 8081, signal);
    expect(screens.at(-1)).toBe(`old:${drained.deviceId}`);
    expect((old.fake.input as FakeInputFactory).opens).toBe(1);
    expect((old.fake.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
    expect((await driver.passthrough!("adb", drained, [])).command).toBe("old");
    await driver.makeReady(drained, { mode: "full", purpose: "recover" });
    await driver.saveSource(drained);
    await driver.shutdown(drained);
    await driver.destroy(drained);
    expect(operations(old)).toEqual([
      "provision",
      "makeReady",
      "saveSource",
      "shutdown",
      "destroy",
    ]);
    await expect(driver.provision(spec("old"))).rejects.toBeInstanceOf(BackendNotRunningError);

    // why: an estimate is a number, so a backend not running is answered by the default backend (ADR 0131 §4) instead of failing the read.
    expect(driver.estimate({ operation: "provision" }, spec("redroid"))).toBe(11);
    expect(driver.backendTakesImageTags!("avd")).toBe(true);
    expect(driver.backendTakesImageTags!("fake")).toBe(false);
  });

  it("lists the backends that answer, a drained one's too, and names the one that fails or is not running unreadable, also one that starts while the listing runs, and the catalog leaves the failed one out", async () => {
    const { avd, driver, old, other } = await rig();
    avd.fake.setManagedReality(reality("avd-1"));
    other.fake.setManagedReality(reality("fake-1"));
    old.fake.setManagedReality(reality("old-1"));
    const ids = async () => {
      const listing = await driver.listManaged();
      return [listing.devices.map((device) => device.deviceId), listing.unreadableBackends];
    };

    expect(await ids()).toEqual([
      ["avd-1", "fake-1", "old-1"],
      ["redroid", "down"],
    ]);
    expect((await driver.listManaged()).devices.map((device) => device.backend)).toEqual([
      "avd",
      "fake",
      "old",
    ]);

    other.fake.failOn("listManaged", 3, new Error("engine unreachable"));
    expect(await ids()).toEqual([
      ["avd-1", "old-1"],
      ["fake", "redroid", "down"],
    ]);

    avd.fake.failOn("listCatalog", 1, new Error("sdk gone"));
    expect(await driver.listCatalog()).toEqual(await other.fake.listCatalog());

    other.fake.failOn("listCatalog", 3, new Error("engine unreachable"));
    avd.fake.failOn("listCatalog", 2, new Error("sdk gone"));
    await expect(driver.listCatalog()).rejects.toThrow("sdk gone");
  });

  it("names a backend that starts while a listing waits on another unreadable, never gone: it is in neither of the lists the listing began with", async () => {
    // why: ADR 0102 §7.
    const clock = new FakeClock();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attempts = { drained: 0, listed: 0 };
    const startsOnSecondTry = (kind: keyof typeof attempts) => () => {
      attempts[kind] += 1;
      return attempts[kind] === 1 ? DOWN : undefined;
    };
    const backend = (id: string, extra: Partial<TestBackendOptions>) =>
      testBackendModule({
        clock,
        fake: { availableOsVersions: ["14"] },
        id,
        platform: "android",
        ...extra,
      });
    const avd = backend("avd", { default: true, imageTags: true, listWait: held });
    const late = backend("late", { engineDown: startsOnSecondTry("listed") });
    const later = backend("later", { engineDown: startsOnSecondTry("drained") });
    const { driver } = await createPlatformDriver({
      clock,
      listed: ["avd", "late"],
      modules: [avd, late, later],
      platform: "android",
      recorded: ["later"],
      services: undefined,
      shared,
    });
    const listing = driver.listManaged();
    await advanceUntil(clock, () => late.started.running > 0 && later.started.drained > 0, {
      stepMs: 30_000,
      withinMs: 30_000,
    });
    release();

    expect((await listing).unreadableBackends).toEqual(["late", "later"]);
    expect((await driver.listManaged()).unreadableBackends).toEqual([]);
  });

  it("answers one android catalog entry made from every running backend's, one backend's own entry when a read names it, and the platform's phones-only entry when none runs", async () => {
    const clock = new FakeClock();
    const backend = (id: string, fake: Partial<FakeOptions>, extra?: Partial<TestBackendOptions>) =>
      testBackendModule({ clock, fake, id, platform: "android", ...extra });
    const avd = () =>
      backend(
        "avd",
        {
          availableOsVersions: ["13", "14"],
          customModels: ["Mine"],
          images: [{ abi: "arm64-v8a", runtime: "14", tag: "google_apis" }],
          knownModels: ["Pixel 8", "Pixel Tablet"],
          modelClasses: { "Pixel 8": "phone", "Pixel Tablet": "tablet" },
          slimCategories: ["store"],
        },
        { default: true },
      );
    const second = () =>
      backend("fake", {
        availableOsVersions: ["14", "15"],
        knownModels: ["Pixel 8", "Fold"],
        modelClasses: { "Pixel 8": "phone", Fold: "phone" },
        modelRuntimes: { Fold: ["15"], "Pixel 8": ["15"] },
        slimCategories: ["store", "games"],
      });
    const platform = async (
      modules: readonly BackendModule<unknown>[],
      listed: readonly string[],
    ) =>
      (
        await createPlatformDriver({
          clock,
          listed,
          modules,
          platform: "android",
          recorded: [],
          services: undefined,
          shared,
        })
      ).driver;

    const merged = await (await platform([avd(), second()], ["avd", "fake"])).listCatalog();

    expect(merged).toMatchObject({
      customModels: ["Mine"],
      defaultRuntime: "14",
      images: [{ abi: "arm64-v8a", runtime: "14", tag: "google_apis" }],
      modelClasses: { Fold: "phone", "Pixel 8": "phone", "Pixel Tablet": "tablet" },
      modelRuntimes: { Fold: ["15"], "Pixel 8": ["13", "14", "15"], "Pixel Tablet": ["13", "14"] },
      models: ["Pixel 8", "Pixel Tablet", "Fold"],
      runtimes: ["13", "14", "15"],
      slimCategories: ["store", "games"],
    });

    // why: ADR 0131 I4: one backend's entry is returned as it is, every field of it.
    expect(await (await platform([avd(), second()], ["avd"])).listCatalog()).toMatchObject({
      customModels: ["Mine"],
      images: [{ abi: "arm64-v8a", runtime: "14", tag: "google_apis" }],
      slimCategories: ["store"],
    });

    const failing = avd();
    failing.fake.failOn("listCatalog", 1, new Error("sdk gone"));
    expect(
      (await (await platform([failing, second()], ["avd", "fake"])).listCatalog()).models,
    ).toEqual(["Pixel 8", "Fold"]);

    expect(
      (await (await platform([avd(), second()], ["avd", "fake"])).listCatalog({ backend: "fake" }))
        .models,
    ).toEqual(["Pixel 8", "Fold"]);
    await expect(
      (await platform([avd(), second()], ["avd"])).listCatalog({ backend: "fake" }),
    ).rejects.toBeInstanceOf(BackendNotRunningError);

    expect(await (await platform([avd()], [])).listCatalog()).toEqual({
      defaultRuntime: undefined,
      modelAliases: {},
      modelClasses: {},
      modelRuntimes: {},
      models: [],
      runtimes: [],
      virtualDevices: false,
    });
  });

  it("lists a level as tag-only for a model only when every backend that pairs the two lists it so", async () => {
    const clock = new FakeClock();
    const backend = (id: string, fake: Partial<FakeOptions>) =>
      testBackendModule({
        clock,
        ...(id === "avd" ? { default: true as const } : {}),
        fake: { availableOsVersions: ["35", "36"], knownModels: ["Pixel 9"], ...fake },
        id,
        platform: "android",
      });
    const tagOnly = { tagOnlyRuntimes: { "Pixel 9": ["36"] } };
    const merged = async (...modules: readonly ReturnType<typeof backend>[]) =>
      (
        await (
          await createPlatformDriver({
            clock,
            listed: modules.map((module) => module.definition.id),
            modules,
            platform: "android",
            recorded: [],
            services: undefined,
            shared,
          })
        ).driver.listCatalog()
      ).tagOnlyRuntimes;

    expect(await merged(backend("avd", tagOnly), backend("fake", {}))).toBeUndefined();
    expect(await merged(backend("avd", tagOnly), backend("fake", tagOnly))).toEqual({
      "Pixel 9": ["36"],
    });
    expect(
      await merged(
        backend("avd", tagOnly),
        backend("fake", { modelRuntimes: { "Pixel 9": ["35"] } }),
      ),
    ).toEqual({ "Pixel 9": ["36"] });
    expect(await merged(backend("avd", tagOnly))).toEqual({ "Pixel 9": ["36"] });
  });

  it("keeps seeds, sources, their settles and the question whether a lease makes a seed with the backend that runs and keeps them, whatever the order, and offers none to a worker that runs none", async () => {
    const clock = new FakeClock();
    const seeded: string[] = [];
    const seeds = {
      defaultImageTag: async () => "google_apis",
      ensure: async () => {
        seeded.push("ensureSeed");
        return { leases: 0, settled: false, sourceId: "seed-1" };
      },
      needsMake: async () => {
        seeded.push("needsSeedMake");
        return true;
      },
      settle: async () => {
        seeded.push("settleSeed");
        return { settled: true } as never;
      },
    };
    const make = () => {
      const avd = testBackendModule({
        clock,
        default: true,
        fake: { availableOsVersions: ["14"] },
        id: "avd",
        platform: "android",
        seeds,
      });
      // why: a backend that keeps no baselines keeps no sources and no seeds: Redroid's shape.
      const other = testBackendModule({
        clock,
        fake: { availableOsVersions: ["14"] },
        id: "fake",
        platform: "android",
        saveRefusal: "a fake device cannot be saved",
      });
      return { avd, other };
    };
    const platform = async (
      { avd, other }: ReturnType<typeof make>,
      listed: readonly string[],
      recorded: readonly string[] = [],
    ) =>
      (
        await createPlatformDriver({
          clock,
          listed,
          modules: [avd, other],
          platform: "android",
          recorded,
          services: undefined,
          shared,
        })
      ).driver;

    const rigged = make();
    const reversed = await platform(rigged, ["fake", "avd"]);
    await reversed.ensureSeed!({} as never);
    await reversed.settleSeed!({} as never, {} as never);
    expect(seeded).toEqual(["ensureSeed", "settleSeed"]);
    await expect(
      reversed.needsSeedMake!(spec("avd")),
      "an avd spec: the emulator backend's answer",
    ).resolves.toBe(true);
    await expect(
      reversed.needsSeedMake!(spec("fake")),
      "a spec of a backend that keeps no seeds: no, and the emulator is not asked",
    ).resolves.toBe(false);
    expect(seeded.slice(2)).toEqual(["needsSeedMake"]);
    await expect(
      reversed.defaultSeedImageTag!(spec("avd")),
      "an avd spec: the emulator backend's tag",
    ).resolves.toBe("google_apis");
    await expect(
      reversed.defaultSeedImageTag!(withoutBackend(spec("avd"))),
      "a spec naming no backend is the default backend's",
    ).resolves.toBe("google_apis");
    await expect(
      reversed.defaultSeedImageTag!(spec("fake")),
      "a spec whose backend keeps no seeds has no tag",
    ).resolves.toBeUndefined();
    await reversed.listSources();
    await reversed.destroySource("seed-1");
    expect(rigged.avd.fake.calls.map((call) => call.operation)).toEqual([
      "listSources",
      "destroySource",
    ]);
    expect(rigged.other.fake.calls).toEqual([]);

    // why: a worker that lists no backend with seeds loads the default one drained: its sources are listed and destroyed, and it makes and settles none.
    const without = make();
    const cleaner = await platform(without, ["fake"]);
    expect(await cleaner.listSources()).toEqual([]);
    expect(cleaner.settleSeed).toBeUndefined();
    expect(cleaner.ensureSeed).toBeUndefined();
    expect(cleaner.needsSeedMake).toBeUndefined();
    expect(cleaner.defaultSeedImageTag).toBeUndefined();
    expect(without.other.fake.calls).toEqual([]);

    const drained = make();
    const draining = await platform(drained, [], ["avd"]);
    await draining.listSources();
    await draining.destroySource("seed-2");
    expect(drained.avd.fake.calls.map((call) => call.operation)).toEqual([
      "listSources",
      "destroySource",
    ]);

    for (const [listed, recorded] of [
      [["avd"], []],
      [[], ["avd"]],
    ] as const) {
      const down = testBackendModule({
        clock,
        default: true,
        engineDown: () => DOWN,
        fake: { availableOsVersions: ["14"] },
        id: "avd",
        platform: "android",
      });
      const unreadable = (
        await createPlatformDriver({
          clock,
          listed,
          modules: [down],
          platform: "android",
          recorded,
          services: undefined,
          shared,
        })
      ).driver;
      // why: unreadable is not gone: the default backend that cannot load answers its sources with `BackendNotRunningError`, whether it is listed or loaded for cleanup.
      await expect(unreadable.listSources()).rejects.toBeInstanceOf(BackendNotRunningError);
      await expect(unreadable.destroySource("seed-3")).rejects.toMatchObject({ backend: "avd" });
    }
  });

  it("asks the backend that made a device for its root, and gives none for a backend that cannot answer or does not run", async () => {
    const { avd, driver, other } = await rig();
    const device = (backend: string): VirtualDriverDevice => ({
      address: "",
      backend,
      deviceId: "device-1",
      driverData: {},
      physical: false,
    });
    const processes = [{ command: "emulator device-1", cpuSeconds: 1, pid: 7, ppid: 1 }];
    avd.fake.cpuRoot = () => 11;
    other.fake.cpuRoot = () => 22;

    expect(driver.cpuRoot!(device("avd"), processes)).toBe(11);
    expect(driver.cpuRoot!(device("fake"), processes)).toBe(22);

    other.fake.cpuRoot = () => undefined;
    expect(driver.cpuRoot!(device("fake"), processes)).toBeUndefined();
    expect(driver.cpuRoot!(device("redroid"), processes)).toBeUndefined();
  });

  it("words a device by the noun its own backend declares, the default backend's for a virtual device that names none, and the platform's for a phone", async () => {
    const { driver } = await rig();
    const virtual = (backend?: string): VirtualDriverDevice => ({
      address: "",
      ...(backend === undefined ? {} : { backend }),
      deviceId: "device-1",
      driverData: {},
      physical: false,
    });
    const phone = (backend?: string): PhysicalDriverDevice => ({
      address: "R58M123ABC",
      ...(backend === undefined ? {} : { backend }),
      deviceId: "phone-1",
      driverData: {},
      enrolledApps: [],
      physical: true,
    });

    expect([
      driver.deviceNoun!(virtual("fake")),
      driver.deviceNoun!(virtual("avd")),
      driver.deviceNoun!(virtual()),
      driver.deviceNoun!(phone()),
      driver.deviceNoun!(phone("phones")),
    ]).toEqual(["a fake device", "an avd device", "an avd device", undefined, undefined]);
  });
});
