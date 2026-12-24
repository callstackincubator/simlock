import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { BackendRejectedError } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { avdModule } from "./backends/avd/index.js";
import { redroidModule, redroidModuleOver } from "./backends/redroid/index.js";
import { androidBackendModules } from "./modules.js";
import { androidFilesystem, avdDirectory, createDriver, EmulatorHost } from "./testing.js";

// why: B6 (ADR 0131): a worker that does not run `avd` keeps what the Android driver gave it before the platform driver, and gains the orphan finding's source.
describe("the Android platform driver of a worker that does not run avd", () => {
  async function without(listed: readonly string[]) {
    const filesystem = new MemoryFilesystem();
    await androidFilesystem({}, filesystem);
    const host = new EmulatorHost(filesystem);
    const before = await createDriver(filesystem, host.runner(), { ids: ["one"] });
    const running = await before.makeReady(
      await before.provision(await before.resolveSpec({ model: "Pixel 5", platform: "android" })),
    );
    const driver = await createDriver(
      filesystem,
      host.runner(),
      { clock: new FakeClock(), defaultImageTag: "default" },
      {
        listed,
        // why: Redroid's engine is down, as on a host without Docker.
        modules: androidBackendModules.map((module) =>
          module.definition.id === redroidModule.definition.id
            ? redroidModuleOver(() =>
                Promise.reject(
                  new BackendRejectedError("engine-unreachable", "docker does not answer"),
                ),
              )
            : module,
        ),
      },
    );
    return { driver, filesystem, running };
  }

  it.each([
    ["it lists no backend", []],
    ["it lists only a backend whose engine is down", ["redroid"]],
  ] as const)(
    "lists an emulator that no record names, keeps its images and its warnings, and serves no lease or catalog entry of its own when %s",
    async (_name, listed) => {
      const { driver, filesystem, running } = await without(listed);

      const reality = await driver.listManaged();
      expect(reality.devices.map((device) => device.deviceId)).toEqual([running.deviceId]);
      expect(await filesystem.exists(join(avdDirectory, running.deviceId))).toBe(true);
      expect((await driver.findComponent("34"))?.serves).toEqual({
        backend: "avd",
        osVersion: "34",
      });
      expect((await driver.advisories!()).map((advisory) => advisory.code)).toEqual([
        "adb-protocol-mismatch",
        "default-image-tag-not-installed",
      ]);
      expect(driver.backends!()).toEqual([]);
      expect(await driver.listCatalog(), "no model or runtime of its own").toMatchObject({
        models: [],
        runtimes: [],
        virtualDevices: false,
      });
      await expect(driver.resolveSpec({ model: "Pixel 5", platform: "android" })).rejects.toThrow(
        "The avd backend of android is not running",
      );
    },
  );

  // why: B13 (ADR 0131): Simlock's adb server never re-attaches a dropped transport, so every Android platform driver confirms a ready device before it grants it, whichever backends the worker lists.
  it.each([
    ["lists no backend", []],
    ["lists only a backend whose engine is down", ["redroid"]],
  ] as const)(
    "asks core to confirm a ready device before it grants one (`confirmReadyBeforeGrant`) when the worker %s",
    async (_name, listed) => {
      const { driver } = await without(listed);

      expect(driver.confirmReadyBeforeGrant).toBe(true);
    },
  );

  // why: a source is the backend's that made it (ADR 0102 §3): the emulator claims the ids its own seeds and baselines get, so another backend's source is never destroyed or settled through it.
  it("claims the ids of its own seeds and baselines and no other backend's source id", async () => {
    const filesystem = new MemoryFilesystem();
    await androidFilesystem({}, filesystem);
    const host = new EmulatorHost(filesystem);
    const phones = await createDriver(filesystem, host.runner(), { ids: ["one"] });
    const opened = await avdModule.open(phones.services).startDrained!();
    const owns = opened.virtual!.sources!.owns;

    expect(["seed_abc", "baseline_abc"].map(owns)).toEqual([true, true]);
    expect(["redroid_abc", "sim_seed_abc", "abc", ""].map(owns)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
