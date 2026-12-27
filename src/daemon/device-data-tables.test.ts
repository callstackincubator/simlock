import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { Registry, registryOwner } from "../core/index.js";
import { androidDeviceDataTable } from "../drivers/android/index.js";
import { iosDeviceDataTable } from "../drivers/ios/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { NodeFilesystem } from "../ports/filesystem/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { openStateDatabase } from "../state/index.js";
import { productionDeviceDataTables } from "./driver-discovery.js";
import { removeDirectory } from "../test-support/remove-directory.js";

it("the production tables declare the backends whose rows 0.12.0 left unnamed: simctl, devicectl and adb, and no virtual one on Android", () => {
  const tables = productionDeviceDataTables();

  expect(tables.get("ios")?.unnamedBackends).toEqual({ physical: "devicectl", virtual: "simctl" });
  expect(tables.get("android")?.unnamedBackends).toEqual({ physical: "adb" });
});

describe("the production device-data tables", () => {
  it("a registry restarted on one state.db returns an iOS and an Android device's driverData unchanged", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock-device-data-"));
    const states: Awaited<ReturnType<typeof openStateDatabase>>[] = [];
    try {
      const clock = new FakeClock(1_000);
      const iosData = {
        deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        name: "simlock-ios-1",
        runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-4",
        slimMarkToken: "tok",
        slimSignature: "sig",
        udid: "9F2C0000-0000-0000-0000-000000000001",
      };
      const androidData = {
        avdName: "simlock_1",
        configHash: "ab12",
        port: 5554,
        serial: "emulator-5554",
      };
      let next = 0;
      const open = async () => {
        const state = await openStateDatabase({
          dataDirectory: directory,
          filesystem: new NodeFilesystem(),
          logger: new NoopLogger(),
          oldFiles: [],
          owners: [registryOwner, iosDeviceDataTable, androidDeviceDataTable],
          sqlite: new NodeSqliteOpener(),
          upgradeStep: "remove it.",
        });
        states.push(state);
        return Registry.load({
          clock,
          deviceData: productionDeviceDataTables(),
          eventBus: new EventBus(clock),
          idGenerator: { generate: () => String((next += 1)) },
          state,
        });
      };
      const registry = await open();
      await registry.registerDevice({
        driverData: iosData,
        driverDeviceId: "drv-ios",
        provisionDuration: 1,
        spec: { model: "iPhone 16", osVersion: "18.4", physical: false, platform: "ios" },
      });
      await registry.registerDevice({
        driverData: androidData,
        driverDeviceId: "drv-android",
        provisionDuration: 1,
        spec: { model: "Pixel 8", osVersion: "35", physical: false, platform: "android" },
      });

      const restarted = await open();
      const byDriverId = new Map(
        restarted.snapshot.virtualDevices.map((device) => [
          device.driverDeviceId,
          device.driverData,
        ]),
      );
      expect(byDriverId.get("drv-ios")).toStrictEqual(iosData);
      expect(byDriverId.get("drv-android")).toStrictEqual(androidData);
    } finally {
      // why: Windows refuses to delete a database file that is still open.
      for (const state of states) state.database.close();
      await removeDirectory(directory);
    }
  });
});
