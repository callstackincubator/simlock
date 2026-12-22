import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import {
  BackendNotRunningError,
  BackendRejectedError,
  type DriverReality,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";

type FakeDriverOptions = ConstructorParameters<typeof FakeDriver>[0];
import { FakeInputFactory } from "../../driver-api/io/input/testing.js";
import { FakeDeviceTcp } from "../../driver-api/io/tcp/testing.js";
import type { ScreenCapture } from "../../driver-api/io/screen/index.js";
import { BackendSupervisor, createAndroidPlatformDriver } from "./index.js";

const SCREEN = { bitrateKbps: 1000, fps: 30, maxDimension: 1080 };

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

async function rig() {
  const clock = new FakeClock();
  const screens: string[] = [];
  const channels = (name: string): Partial<FakeDriverOptions> => ({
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
  const fake = (
    estimate: number,
    name: string,
    physicalDevices: FakeDriverOptions["physicalDevices"] = [],
  ) =>
    new FakeDriver({
      availableOsVersions: ["14"],
      clock,
      estimateMs: { provision: estimate },
      leaseEnvironment: { WHO: name },
      physicalDevices,
      platform: "android",
      ...channels(name),
    });
  const phones = fake(33, "phones", [{ ids: ["R58M123ABC"] }]);
  const avd = fake(11, "avd");
  const other = fake(22, "fake");
  const old = fake(44, "old");
  const supervisor = new BackendSupervisor({
    clock,
    starters: [{ drained: true, id: "old", imageTags: false, start: async () => old }],
  });
  await supervisor.start();
  const driver = createAndroidPlatformDriver({
    backends: [
      { backend: avd, id: "avd", imageTags: true },
      { backend: other, id: "fake" },
    ],
    drainedNotRunning: ["down"],
    notRunning: ["redroid"],
    phones,
    supervisor,
  });
  const operations = (driverCalls: FakeDriver) => driverCalls.calls.map((call) => call.operation);
  return { avd, driver, old, operations, other, phones, screens };
}

describe("the Android platform driver", () => {
  it("sends every virtual verb of a device (screen, input, device TCP and passthrough too) to the backend its spec names, every phone verb to its phone part, and a device of a backend not running is never sent anywhere", async () => {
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
      expect((own.input as FakeInputFactory).opens).toBe(1);
      expect((own.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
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
    expect((phones.input as FakeInputFactory).opens).toBe(1);
    expect((phones.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
    expect((await driver.passthrough!("adb", phone, [])).command).toBe("phones");
    expect((await driver.passthrough!("adb", undefined, [])).command).toBe("phones");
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
      ...(await old.provision(spec("old"))),
      backend: "old",
      physical: false,
    };
    expect(driver.leaseEnvironment(drained)).toEqual({ WHO: "old" });
    expect(driver.deviceTcp!.supports(drained)).toBe(true);
    await driver.screenCapture!.open(drained, SCREEN, signal);
    await driver.input!.open(drained, signal);
    await driver.deviceTcp!.reverse(drained, 8081, signal);
    expect(screens.at(-1)).toBe(`old:${drained.deviceId}`);
    expect((old.input as FakeInputFactory).opens).toBe(1);
    expect((old.deviceTcp as FakeDeviceTcp).reverseLog).toEqual([8081]);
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

    expect(driver.estimate({ operation: "provision" }, spec("redroid"))).toBe(33);
    expect(driver.backendTakesImageTags!("avd")).toBe(true);
    expect(driver.backendTakesImageTags!("fake")).toBe(false);
  });

  it("lists the backends that answer, a drained one's too, and names the one that fails or is not running unreadable, also one that starts while the listing runs, and the catalog leaves the failed one out", async () => {
    const { avd, driver, old, other } = await rig();
    avd.setManagedReality(reality("avd-1"));
    other.setManagedReality(reality("fake-1"));
    old.setManagedReality(reality("old-1"));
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

    other.failOn("listManaged", 3, new Error("engine unreachable"));
    expect(await ids()).toEqual([
      ["avd-1", "old-1"],
      ["fake", "redroid", "down"],
    ]);

    avd.failOn("listCatalog", 1, new Error("sdk gone"));
    expect(await driver.listCatalog()).toEqual(await other.listCatalog());

    other.failOn("listCatalog", 3, new Error("engine unreachable"));
    avd.failOn("listCatalog", 2, new Error("sdk gone"));
    await expect(driver.listCatalog()).rejects.toThrow("sdk gone");

    // why: ADR 0102 §7: a backend that starts while the listing waits on another is in neither of the lists the listing began with, and its devices were not read: they are unreadable, never gone.
    const clock = new FakeClock();
    let release: () => void = () => undefined;
    const held = new Promise<DriverReality>((resolve) => {
      release = () => resolve(reality("held-1"));
    });
    const slow = new Proxy(avd, {
      get: (target, property) =>
        property === "listManaged" ? async () => await held : Reflect.get(target, property, target),
    });
    const attempts = { drained: 0, listed: 0 };
    const startsOnSecondTry = (kind: keyof typeof attempts) => async () => {
      attempts[kind] += 1;
      if (attempts[kind] === 1) throw new BackendRejectedError("engine-unreachable", "down");
      return other;
    };
    const supervisor = new BackendSupervisor({
      clock,
      starters: [
        { id: "late", imageTags: false, start: startsOnSecondTry("listed") },
        { drained: true, id: "later", imageTags: false, start: startsOnSecondTry("drained") },
      ],
    });
    await supervisor.start();
    const racing = createAndroidPlatformDriver({
      backends: [{ backend: slow, id: "avd" }],
      phones: avd,
      supervisor,
    });
    const listing = racing.listManaged();
    await advanceUntil(
      clock,
      () => supervisor.notRunning().length + supervisor.drainedNotRunning().length === 0,
      {
        stepMs: 30_000,
        withinMs: 30_000,
      },
    );
    release();

    expect((await listing).unreadableBackends).toEqual(["late", "later"]);
    expect((await racing.listManaged()).unreadableBackends).toEqual([]);
  });

  it("answers one android catalog entry made from every running backend's, one backend's own entry when a read names it, and the platform's phones-only entry when none runs", async () => {
    const clock = new FakeClock();
    const backend = (id: string, options: Partial<FakeDriverOptions>) =>
      new FakeDriver({ backend: id, clock, platform: "android", ...options });
    const avd = backend("avd", {
      availableOsVersions: ["13", "14"],
      customModels: ["Mine"],
      images: [{ abi: "arm64-v8a", runtime: "14", tag: "google_apis" }],
      knownModels: ["Pixel 8", "Pixel Tablet"],
      modelClasses: { "Pixel 8": "phone", "Pixel Tablet": "tablet" },
    });
    const second = backend("fake", {
      availableOsVersions: ["14", "15"],
      knownModels: ["Pixel 8", "Fold"],
      modelClasses: { "Pixel 8": "phone", Fold: "phone" },
      modelRuntimes: { Fold: ["15"], "Pixel 8": ["15"] },
    });
    const platform = (...running: readonly [string, FakeDriver][]) =>
      createAndroidPlatformDriver({
        backends: running.map(([id, own]) => ({ backend: own, id })),
        phones: backend("avd", {}),
      });

    const merged = await platform(["avd", avd], ["fake", second]).listCatalog();

    expect(merged).toMatchObject({
      customModels: ["Mine"],
      defaultRuntime: "14",
      images: [{ abi: "arm64-v8a", runtime: "14", tag: "google_apis" }],
      modelClasses: { Fold: "phone", "Pixel 8": "phone", "Pixel Tablet": "tablet" },
      modelRuntimes: { Fold: ["15"], "Pixel 8": ["13", "14", "15"], "Pixel Tablet": ["13", "14"] },
      models: ["Pixel 8", "Pixel Tablet", "Fold"],
      runtimes: ["13", "14", "15"],
    });

    avd.failOn("listCatalog", 2, new Error("sdk gone"));
    expect((await platform(["avd", avd], ["fake", second]).listCatalog()).models).toEqual([
      "Pixel 8",
      "Fold",
    ]);

    expect(
      (await platform(["avd", avd], ["fake", second]).listCatalog({ backend: "fake" })).models,
    ).toEqual(["Pixel 8", "Fold"]);
    await expect(platform(["avd", avd]).listCatalog({ backend: "fake" })).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );

    expect(await platform().listCatalog()).toEqual({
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
    const backend = (id: string, options: Partial<FakeDriverOptions>) =>
      new FakeDriver({
        availableOsVersions: ["35", "36"],
        backend: id,
        clock,
        knownModels: ["Pixel 9"],
        platform: "android",
        ...options,
      });
    const tagOnly = { tagOnlyRuntimes: { "Pixel 9": ["36"] } };
    const merged = (...running: readonly [string, FakeDriver][]) =>
      createAndroidPlatformDriver({
        backends: running.map(([id, own]) => ({ backend: own, id })),
        phones: backend("avd", {}),
      })
        .listCatalog()
        .then((entry) => entry.tagOnlyRuntimes);

    expect(
      await merged(["avd", backend("avd", tagOnly)], ["fake", backend("fake", {})]),
    ).toBeUndefined();
    expect(
      await merged(["avd", backend("avd", tagOnly)], ["fake", backend("fake", tagOnly)]),
    ).toEqual({ "Pixel 9": ["36"] });
    expect(
      await merged(
        ["avd", backend("avd", tagOnly)],
        ["fake", backend("fake", { modelRuntimes: { "Pixel 9": ["35"] } })],
      ),
    ).toEqual({ "Pixel 9": ["36"] });
    expect(await merged(["avd", backend("avd", tagOnly)])).toEqual({ "Pixel 9": ["36"] });
  });

  it("keeps seeds, sources, their settles and the question whether a lease makes a seed with the avd backend whatever the order, and offers none without it", async () => {
    const { avd, other, operations } = await rig();
    const phones = new FakeDriver({ clock: new FakeClock(), platform: "android" });
    const platform = (...order: readonly ("avd" | "fake")[]) =>
      createAndroidPlatformDriver({
        backends: order.map((id) => ({ backend: id === "avd" ? avd : other, id })),
        phones,
      });

    const seeded: string[] = [];
    Object.assign(avd, {
      ensureSeed: async () => void seeded.push("ensureSeed"),
      needsSeedMake: async () => {
        seeded.push("needsSeedMake");
        return true;
      },
      settleSeed: async () => void seeded.push("settleSeed"),
      defaultSeedImageTag: async () => "google_apis",
    });
    const reversed = platform("fake", "avd");
    await reversed.ensureSeed!({} as never);
    await reversed.settleSeed!({} as never, {} as never);
    expect(seeded).toEqual(["ensureSeed", "settleSeed"]);
    await expect(
      reversed.needsSeedMake!(spec("avd")),
      "an avd spec: the emulator backend's answer",
    ).resolves.toBe(true);
    await expect(
      reversed.needsSeedMake!(spec("redroid")),
      "a redroid spec: no, and the emulator is not asked",
    ).resolves.toBe(false);
    expect(seeded.slice(2)).toEqual(["needsSeedMake"]);
    await expect(
      reversed.defaultSeedImageTag!(spec("avd")),
      "an avd spec: the emulator backend's tag",
    ).resolves.toBe("google_apis");
    await expect(
      reversed.defaultSeedImageTag!(withoutBackend(spec("avd"))),
      "a spec naming no backend is the emulator's",
    ).resolves.toBe("google_apis");
    await expect(
      reversed.defaultSeedImageTag!(spec("redroid")),
      "a redroid spec has no seed, so no tag",
    ).resolves.toBeUndefined();
    await reversed.listSources();
    await reversed.destroySource("seed-1");
    expect(operations(avd)).toEqual(["listSources", "destroySource"]);
    expect(operations(other)).toEqual([]);
    expect(operations(phones)).toEqual([]);

    const without = platform("fake");
    expect(await without.listSources()).toEqual([]);
    expect(without.settleSeed).toBeUndefined();
    expect(without.ensureSeed).toBeUndefined();
    expect(without.needsSeedMake).toBeUndefined();
    expect(without.defaultSeedImageTag).toBeUndefined();
    expect(operations(other)).toEqual([]);

    const drainedSupervisor = new BackendSupervisor({
      clock: new FakeClock(),
      starters: [{ drained: true, id: "avd", imageTags: false, start: async () => avd }],
    });
    await drainedSupervisor.start();
    const drainedAvd = createAndroidPlatformDriver({
      backends: [],
      phones,
      supervisor: drainedSupervisor,
    });
    await drainedAvd.listSources();
    await drainedAvd.destroySource("seed-2");
    expect(operations(avd)).toEqual([
      "listSources",
      "destroySource",
      "listSources",
      "destroySource",
    ]);

    for (const unreadable of [{ notRunning: ["avd"] }, { drainedNotRunning: ["avd"] }]) {
      const down = createAndroidPlatformDriver({ backends: [], phones, ...unreadable });
      await expect(down.listSources()).rejects.toBeInstanceOf(BackendNotRunningError);
      await expect(down.destroySource("seed-3")).rejects.toMatchObject({ backend: "avd" });
    }
    await expect(without.destroySource("seed-4")).rejects.toBeInstanceOf(BackendNotRunningError);
  });
});

describe("the Android platform driver's CPU root", () => {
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
    avd.cpuRoot = () => 11;
    other.cpuRoot = () => 22;

    expect(driver.cpuRoot!(device("avd"), processes)).toBe(11);
    expect(driver.cpuRoot!(device("fake"), processes)).toBe(22);

    Object.defineProperty(other, "cpuRoot", { value: undefined });
    expect(driver.cpuRoot!(device("fake"), processes)).toBeUndefined();
    expect(driver.cpuRoot!(device("redroid"), processes)).toBeUndefined();
  });
});
