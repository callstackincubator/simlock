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
      expect(main.started, "the default starts drained and not running").toEqual({
        drained: 1,
        running: 0,
      });
      expect(
        (await first.driver.listManaged()).devices.map((device) => device.backend),
        "a drained backend lists its devices",
      ).toEqual(["engine"]);
      expect(made.backend).toBe("engine");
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
    const engine = backend("android", { componentPrefix: "engine-", id: "engine" });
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
    await expect(unlisted.driver.findComponent("engine-34")).rejects.toBeInstanceOf(
      BackendNotRunningError,
    );
  });
});
