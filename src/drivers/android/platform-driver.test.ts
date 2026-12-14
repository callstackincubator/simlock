import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import {
  BackendNotRunningError,
  type DriverReality,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { FakeDriver, type FakeDriverOptions } from "../../driver-api/testing.js";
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
});
