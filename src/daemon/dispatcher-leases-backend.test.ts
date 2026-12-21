import { describe, expect, it } from "vitest";

import { FakeDriver, fakeDeviceDataTable } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { baselinesOwner, registryOwner } from "../core/index.js";
import {
  createDriver,
  defaultSetListed,
  image,
  imagesListed,
  listFixture,
  listInvocation,
  memorySourceDatabase,
} from "../drivers/ios/testing.js";
import { iosBackendModules, iosShared, type IosServices } from "../drivers/ios/index.js";
import { createPlatformDriver } from "../drivers/platform/index.js";
import { testBackendModule } from "../drivers/platform/testing.js";
import { BackendRejectedError, type BackendModule } from "../driver-api/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { classifyError } from "./error-code.js";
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
async function updatedIosWorker(
  options: {
    readonly listed?: readonly string[];
    readonly modules?: readonly BackendModule<IosServices>[];
  } = {},
) {
  const runner = new ScriptedProcessRunner([
    { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
    imagesListed([image("26.5", "23F79")]),
    defaultSetListed({}),
    // why: the lease reads the runtimes and the simulators, and the removal reads both again before it judges the runtime in use.
    ...Array.from({ length: 3 }, () => [
      imagesListed([image("26.5", "23F79")]),
      defaultSetListed({}),
    ]).flat(),
  ]);
  const filesystem = new MemoryFilesystem();
  const database = await memorySourceDatabase();
  const simctl = await createDriver(runner, new FakeClock(1_000), filesystem, database);
  const built = await createPlatformDriver({
    clock: new FakeClock(1_000),
    listed: options.listed ?? ["simctl"],
    modules: options.modules ?? iosBackendModules,
    platform: "ios",
    recorded: [],
    services: { driver: simctl },
    shared: iosShared(simctl),
  });
  const android = new FakeDriver({
    availableOsVersions: ["36"],
    backend: "avd",
    clock: new FakeClock(1_000),
    physicalDevices: [{ ids: ["R58M123ABC"] }],
    platform: "android",
  });
  android.setPhysicalPresence("R58M123ABC", true);
  const worker = await buildDispatcher({
    extraDrivers: [inFakeDeviceData(built.driver), android],
    seedState: (state) => {
      const insert = state.database.prepare(
        `INSERT INTO devices (id, platform, physical, driver_device_id, state, model, os_version, class, mode, created_at, ready_at)
         VALUES (?, 'ios', ?, ?, 'ready', ?, ?, ?, ?, 1, 1)`,
      );
      insert.run("dev_sim", 0, SIMULATOR_UDID, "iPhone 16", "26.5", null, "full");
      insert.run("dev_phone", 1, "00008110-001A2B3C4D5E", "iPhone 15", "18.4", "phone", null);
      state.database
        .prepare(
          `INSERT INTO devices (id, platform, physical, driver_device_id, state, model, os_version, class, created_at, ready_at)
           VALUES ('dev_android_phone', 'android', 1, 'R58M123ABC', 'ready', 'Pixel 8', '14', 'phone', 1, 1)`,
        )
        .run();
      fakeDeviceDataTable.write(state.database, "dev_sim", {
        fakeDeviceId: JSON.stringify({
          deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          name: "simlock-device-1",
          runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
          udid: SIMULATOR_UDID,
        }),
      });
      // why: Simlock installed this runtime, so a removal of it is judged by its devices, not refused as a runtime it never installed.
      state.database
        .prepare(
          "INSERT INTO components (platform, version, installed_at) VALUES ('ios', '26.5', 1)",
        )
        .run();
      const receipt = state.database.prepare(
        "INSERT INTO component_receipt (platform, version, key, value) VALUES ('ios', '26.5', ?, ?)",
      );
      receipt.run("build", "23F79");
      receipt.run("image", "IMG-26.5-23F79");
      // why: an iOS baseline saved before the update names no backend (ADR 0131 S2).
      state.database
        .prepare(
          `INSERT INTO baselines (name, version, platform, model, os_version, mode, saved_at, source_id)
           VALUES ('app', 1, 'ios', 'iPhone 16', '26.5', 'full', '2026-11-02T13:40:00.000Z', 'src-app')`,
        )
        .run();
      // why: the steps an update runs on a state.db that holds these rows with no backend (ADR 0131 S1 and S2).
      state.database.exec(registryOwner.migrations.at(-1)!);
      state.database.exec(baselinesOwner.migrations.at(-1)!);
    },
  });
  return { ...worker, runner };
}

describe("Dispatcher: an iOS device's backend, on the real iOS driver", () => {
  it("a worker updated with a simulator, an iPhone and an Android phone on record shows simctl, devicectl and adb in status, leases the same simulator for --requires simctl without making another, and lists simctl in the catalog", async () => {
    const { dispatcher, runner } = await updatedIosWorker();
    const admin = session({ principal: "operator", role: "admin" });
    const agent = session({ principal: "tok_owner" });

    const before = (await dispatcher.dispatch("status.get", {}, admin)) as {
      devices: { id: string; spec: { backend?: string } }[];
    };
    expect(
      Object.fromEntries(before.devices.map((device) => [device.id, device.spec.backend])),
    ).toEqual({ dev_android_phone: "adb", dev_phone: "devicectl", dev_sim: "simctl" });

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
    const removal = await dispatcher
      .dispatch("component.remove", { platform: "ios", version: "26.5" }, admin)
      .catch((error: unknown) => error);
    // why: the simulator that holds the lease is a device of simctl, which serves the runtime: its removal is refused while the lease stands.
    expect(classifyError(removal)).toBe("COMPONENT_IN_USE");
    expect(runner.calls.filter((call) => call.args.some((arg) => arg === "create"))).toEqual([]);
  });
});

describe("Dispatcher: a caller names a backend on an iOS or phone lease", () => {
  it("serves --requires simctl a simulator, and refuses simulators that are off, an untagged iPhone's devicectl and an Android phone's adb with 'This worker cannot serve <tag>'", async () => {
    const on = await updatedIosWorker();
    const off = await updatedIosWorker({ listed: [] });
    const agent = session({ principal: "tok_owner" });
    const rows = [
      {
        name: "simulators on, --requires simctl",
        refusal: undefined,
        request: { model: "iPhone 16", osVersion: "26.5", platform: "ios", requires: ["simctl"] },
        worker: on,
      },
      {
        name: "simulators off, --requires simctl",
        refusal: "This worker cannot serve simctl",
        request: { model: "iPhone 16", osVersion: "26.5", platform: "ios", requires: ["simctl"] },
        worker: off,
      },
      {
        name: "--physical --requires devicectl on an untagged iPhone",
        refusal: "This worker cannot serve devicectl",
        request: { physical: true, platform: "ios", requires: ["devicectl"] },
        worker: on,
      },
      {
        name: "--physical on the Android phone, naming no backend",
        refusal: undefined,
        request: { physical: true, platform: "android" },
        worker: on,
      },
      {
        name: "--physical --requires adb on an Android phone",
        refusal: "This worker cannot serve adb",
        request: { physical: true, platform: "android", requires: ["adb"] },
        worker: on,
      },
    ];

    const answers = [];
    for (const [index, row] of rows.entries()) {
      const answer = await row.worker.dispatcher
        .dispatch(
          "lease.request",
          { ...row.request, noWait: true, requesterId: `r${index}` },
          agent,
        )
        .then(
          (grant) => ({ model: grant.device.spec.model }),
          (error: unknown) => ({
            code: classifyError(error),
            message: (error as Error).message,
          }),
        );
      answers.push([row.name, answer]);
    }

    expect(answers).toEqual([
      [rows[0]!.name, { model: "iPhone 16" }],
      [rows[1]!.name, { code: "CAPABILITY_MISSING", message: rows[1]!.refusal }],
      [rows[2]!.name, { code: "CAPABILITY_MISSING", message: rows[2]!.refusal }],
      [rows[3]!.name, { model: "Pixel 8" }],
      [rows[4]!.name, { code: "CAPABILITY_MISSING", message: rows[4]!.refusal }],
    ]);
  });

  it("refuses an image tag on an iOS lease with BAD_REQUEST, in the resolver's words, and serves the same request without it", async () => {
    const { dispatcher } = await updatedIosWorker();
    const agent = session({ principal: "tok_owner" });
    const request = { model: "iPhone 16", osVersion: "26.5", platform: "ios", noWait: true };

    const refused = await dispatcher
      .dispatch("lease.request", { ...request, imageTag: "default", requesterId: "a" }, agent)
      .catch((error: unknown) => error);
    expect({ code: classifyError(refused), message: (refused as Error).message }).toEqual({
      code: "BAD_REQUEST",
      message: "ios lease requests do not take an image tag on simctl",
    });
    await expect(
      dispatcher.dispatch("lease.request", { ...request, requesterId: "b" }, agent),
    ).resolves.toMatchObject({ device: { id: "dev_sim" } });
  });

  it("goes on leasing a simulator of simctl when a backend listed beside it will not start", async () => {
    const down = testBackendModule({
      clock: new FakeClock(1_000),
      engineDown: () =>
        new BackendRejectedError("engine-unreachable", "the engine does not answer"),
      id: "down",
      platform: "ios",
    });
    const { dispatcher } = await updatedIosWorker({
      listed: ["down", "simctl"],
      modules: [...iosBackendModules, down],
    });

    const grant = await dispatcher.dispatch(
      "lease.request",
      {
        model: "iPhone 16",
        noWait: true,
        osVersion: "26.5",
        platform: "ios",
        requesterId: "a",
        requires: ["simctl"],
      },
      session({ principal: "tok_owner" }),
    );

    expect(grant.device).toMatchObject({ id: "dev_sim", spec: { backend: "simctl" } });
  });

  it("serves a request for an iOS baseline saved before the update with --requires simctl as a simulator's, and refuses it where simulators are off", async () => {
    const ask = async (listed: readonly string[]) => {
      const { dispatcher } = await updatedIosWorker({ listed });
      return await dispatcher
        .dispatch(
          "lease.request",
          {
            baseline: "app",
            noWait: true,
            platform: "ios",
            requesterId: "a",
            requires: ["simctl"],
          },
          session({ principal: "tok_owner" }),
        )
        .catch((error: unknown) => ({
          code: classifyError(error),
          message: (error as Error).message,
        }));
    };

    // why: the saved source is not on this scripted disk, so the request gets as far as the simulator driver and is refused there, past the backend check that refused it before the update.
    expect(await ask(["simctl"])).toEqual({
      code: "PROVISION_FAILED",
      message: "iOS keeps no ready source src-app",
    });
    expect(await ask([])).toEqual({
      code: "CAPABILITY_MISSING",
      message: "This worker cannot serve simctl",
    });
  });
});
