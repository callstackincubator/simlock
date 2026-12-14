import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import {
  BackendNotRunningError,
  type DriverReality,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";

type FakeDriverOptions = ConstructorParameters<typeof FakeDriver>[0];
import { createAndroidPlatformDriver } from "./index.js";

function spec(backend: string): VirtualSpec {
  return { backend, model: "Pixel 8", osVersion: "14", physical: false, platform: "android" };
}

function reality(deviceId: string): DriverReality {
  return {
    devices: [{ address: "", deviceId, driverData: {}, runState: "running" }],
    processes: [],
  };
}

function rig() {
  const clock = new FakeClock();
  const fake = (estimate: number, physicalDevices: FakeDriverOptions["physicalDevices"] = []) =>
    new FakeDriver({
      availableOsVersions: ["14"],
      clock,
      estimateMs: { provision: estimate },
      physicalDevices,
      platform: "android",
    });
  const phones = fake(33, [{ ids: ["R58M123ABC"] }]);
  const avd = fake(11);
  const other = fake(22);
  const driver = createAndroidPlatformDriver({
    backends: [
      { backend: avd, id: "avd" },
      { backend: other, id: "fake" },
    ],
    notRunning: ["redroid"],
    phones,
  });
  const operations = (driverCalls: FakeDriver) => driverCalls.calls.map((call) => call.operation);
  return { avd, driver, operations, other, phones };
}

describe("the Android platform driver", () => {
  it("sends every virtual verb of a device to the backend its spec names, every phone verb to its phone part, and a device of a backend not running is never sent anywhere", async () => {
    const { avd, driver, operations, other, phones } = rig();
    const lifecycle = ["provision", "makeReady", "shutdown", "destroy"] as const;

    for (const [id, own, estimate] of [
      ["avd", avd, 11],
      ["fake", other, 22],
    ] as const) {
      const made = await driver.provision(spec(id));
      const device: VirtualDriverDevice = { ...made, backend: id, physical: false };
      await driver.makeReady(device, { mode: "full", purpose: "prepare" });
      await driver.shutdown(device);
      await driver.destroy(device);

      expect(operations(own)).toEqual(lifecycle);
      expect(driver.estimate({ operation: "provision" }, spec(id))).toBe(estimate);
    }
    expect(operations(avd)).toEqual(lifecycle);
    expect(operations(other)).toEqual(lifecycle);

    await driver.listPresentPhysical([{ driverDeviceId: "R58M123ABC" }]);
    await driver.inspectPhysical("R58M123ABC");
    expect(operations(phones)).toEqual(["listPresentPhysical", "inspectPhysical"]);

    const stranded: VirtualDriverDevice = {
      address: "",
      backend: "redroid",
      deviceId: "redroid-0123456789ab",
      driverData: {},
      physical: false,
    };
    await expect(driver.shutdown(stranded)).rejects.toBeInstanceOf(BackendNotRunningError);
    await expect(driver.destroy(stranded)).rejects.toMatchObject({ backend: "redroid" });
    expect(operations(avd)).toEqual(lifecycle);
    expect(operations(phones)).toEqual(["listPresentPhysical", "inspectPhysical"]);
  });

  it("lists the backends that answer and names the one that fails or is not running unreadable, and the catalog leaves the failed one out", async () => {
    const { avd, driver, other } = rig();
    avd.setManagedReality(reality("avd-1"));
    other.setManagedReality(reality("fake-1"));
    const ids = async () => {
      const listing = await driver.listManaged();
      return [listing.devices.map((device) => device.deviceId), listing.unreadableBackends];
    };

    expect(await ids()).toEqual([["avd-1", "fake-1"], ["redroid"]]);

    other.failOn("listManaged", 2, new Error("engine unreachable"));
    expect(await ids()).toEqual([["avd-1"], ["fake", "redroid"]]);

    avd.failOn("listCatalog", 1, new Error("sdk gone"));
    expect(await driver.listCatalog()).toEqual(await other.listCatalog());

    other.failOn("listCatalog", 3, new Error("engine unreachable"));
    avd.failOn("listCatalog", 2, new Error("sdk gone"));
    await expect(driver.listCatalog()).rejects.toThrow("sdk gone");
  });

  it("answers one android catalog entry made from every running backend's, and the platform's phones-only entry when none runs", async () => {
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

  it("keeps seeds, sources and their settles with the avd backend whatever the order, and offers none without it", async () => {
    const { avd, other, operations } = rig();
    const phones = new FakeDriver({ clock: new FakeClock(), platform: "android" });
    const platform = (...order: readonly ("avd" | "fake")[]) =>
      createAndroidPlatformDriver({
        backends: order.map((id) => ({ backend: id === "avd" ? avd : other, id })),
        phones,
      });

    const reversed = platform("fake", "avd");
    await reversed.listSources();
    await reversed.destroySource("seed-1");
    expect(operations(avd)).toEqual(["listSources", "destroySource"]);
    expect(operations(other)).toEqual([]);
    expect(operations(phones)).toEqual([]);

    const without = platform("fake");
    expect(await without.listSources()).toEqual([]);
    expect(without.settleSeed).toBeUndefined();
    expect(without.ensureSeed).toBeUndefined();
    expect(operations(other)).toEqual([]);
  });
});
