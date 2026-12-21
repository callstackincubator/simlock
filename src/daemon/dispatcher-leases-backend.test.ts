import { describe, expect, it } from "vitest";

import { FakeDriver, fakeDeviceDataTable } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { registryOwner } from "../core/index.js";
import {
  createDriver,
  defaultSetListed,
  image,
  imagesListed,
  listDevicesInvocation,
  listFixture,
  listInvocation,
  memorySourceDatabase,
} from "../drivers/ios/testing.js";
import { iosBackendModules, iosShared } from "../drivers/ios/index.js";
import { createPlatformDriver } from "../drivers/platform/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { inFakeDeviceData } from "./test-driver-data.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: a virtual device's backend", () => {
  it("lease.request, status.get and list.get show an Android virtual device's backend in its spec", async () => {
    const { dispatcher, engine } = await buildDispatcher({
      extraDrivers: [
        new FakeDriver({
          availableOsVersions: ["36"],
          backend: "avd",
          clock: new FakeClock(1_000),
          platform: "android",
        }),
      ],
    });
    await engine.convergeRunningCapacity();
    const agent = session({ principal: "tok_owner" });
    const android = await dispatcher.dispatch(
      "lease.request",
      { model: "Pixel 8", osVersion: "36", platform: "android", requesterId: "android" },
      agent,
    );

    const status = await dispatcher.dispatch("status.get", {}, agent);
    const listed = (await dispatcher.dispatch(
      "list.get",
      { kind: "devices" },
      session({ role: "admin" }),
    )) as { id: string; spec: { backend?: string } }[];

    expect(android.device.spec).toMatchObject({ backend: "avd" });
    for (const devices of [status.devices ?? [], listed]) {
      const specs = Object.fromEntries(devices.map((device) => [device.id, device.spec]));
      expect(specs[android.device.id]).toMatchObject({ backend: "avd", platform: "android" });
    }
  });
});

const SIMULATOR_UDID = "00000000-0000-0000-0000-0000000000a1";

/** why: a worker's dispatcher over the real iOS platform driver on a scripted `simctl`, with one ready simulator and one enrolled iPhone that an update left in `state.db` with no backend: the update's own migration step runs on them. */
async function updatedIosWorker() {
  const runner = new ScriptedProcessRunner([
    { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
    imagesListed([image("26.5", "23F79")]),
    defaultSetListed({}),
    {
      match: listDevicesInvocation,
      result: { code: 0, stderr: "", stdout: JSON.stringify({ devices: {} }) },
    },
  ]);
  const filesystem = new MemoryFilesystem();
  const database = await memorySourceDatabase();
  const simctl = await createDriver(runner, new FakeClock(1_000), filesystem, database);
  const built = await createPlatformDriver({
    clock: new FakeClock(1_000),
    listed: ["simctl"],
    modules: iosBackendModules,
    platform: "ios",
    recorded: [],
    services: { driver: simctl },
    shared: iosShared(simctl),
  });
  const worker = await buildDispatcher({
    extraDrivers: [inFakeDeviceData(built.driver)],
    seedState: (state) => {
      const insert = state.database.prepare(
        `INSERT INTO devices (id, platform, physical, driver_device_id, state, model, os_version, class, mode, created_at, ready_at)
         VALUES (?, 'ios', ?, ?, 'ready', ?, ?, ?, ?, 1, 1)`,
      );
      insert.run("dev_sim", 0, SIMULATOR_UDID, "iPhone 16", "26.5", null, "full");
      insert.run("dev_phone", 1, "00008110-001A2B3C4D5E", "iPhone 15", "18.4", "phone", null);
      fakeDeviceDataTable.write(state.database, "dev_sim", {
        fakeDeviceId: JSON.stringify({
          deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          name: "simlock-device-1",
          runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
          udid: SIMULATOR_UDID,
        }),
      });
      // why: the step an update runs on a state.db that holds these rows with no backend (ADR 0131 S1).
      state.database.exec(registryOwner.migrations.at(-1)!);
    },
  });
  return { ...worker, runner };
}

describe("Dispatcher: an iOS device's backend, on the real iOS driver", () => {
  it("a worker updated with a simulator and an iPhone on record shows simctl and devicectl in status, leases the same simulator for --requires simctl without making another, and lists simctl in the catalog", async () => {
    const { dispatcher, runner } = await updatedIosWorker();
    const admin = session({ principal: "operator", role: "admin" });
    const agent = session({ principal: "tok_owner" });

    const before = (await dispatcher.dispatch("status.get", {}, admin)) as {
      devices: { id: string; spec: { backend?: string } }[];
    };
    expect(
      Object.fromEntries(before.devices.map((device) => [device.id, device.spec.backend])),
    ).toEqual({ dev_phone: "devicectl", dev_sim: "simctl" });

    const grant = await dispatcher.dispatch(
      "lease.request",
      {
        model: "iPhone 16",
        osVersion: "26.5",
        platform: "ios",
        requesterId: "agent",
        requires: ["simctl"],
      },
      agent,
    );

    expect(grant.device).toMatchObject({ id: "dev_sim", spec: { backend: "simctl" } });
    const during = (await dispatcher.dispatch("status.get", {}, admin)) as {
      devices: { id: string; spec: { backend?: string }; state: string }[];
    };
    expect(during.devices.find((device) => device.id === "dev_sim")).toMatchObject({
      spec: { backend: "simctl" },
      state: "leased",
    });
    const catalog = (await dispatcher.dispatch("catalog.get", { platform: "ios" }, agent)) as {
      platforms: { platform: string; virtualTags?: string[] }[];
    };
    expect(catalog.platforms.find((entry) => entry.platform === "ios")?.virtualTags).toContain(
      "simctl",
    );
    // why: the runtime serves devices of simctl, so the simulator that holds the lease counts against it, which is what keeps a removal of the runtime refused.
    const components = (await dispatcher.dispatch(
      "component.list",
      { platform: "ios" },
      admin,
    )) as {
      components: { devices: number; version: string }[];
    };
    expect(components.components).toEqual([
      expect.objectContaining({ devices: 1, version: "26.5" }),
    ]);
    expect(runner.calls.filter((call) => call.args.some((arg) => arg === "create"))).toEqual([]);
  });
});
