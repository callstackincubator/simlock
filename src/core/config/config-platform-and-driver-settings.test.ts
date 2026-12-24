import { describe, expect, it, vi } from "vitest";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { booleanValue } from "../../shared/validation/index.js";
import { driverConfig, type DriverConfigEntry, loadConfig } from "./index.js";
import { dottedValue, configPath, createStats } from "./test-config.js";

describe("loadConfig", () => {
  it("defaults ios.defaultMode to full", async () => {
    const config = await loadConfig({
      configPath,
      filesystem: new MemoryFilesystem(),
      systemStats: createStats(),
    });

    expect(config.ios.defaultMode).toBe("full");
  });

  it("applies a file-level ios.defaultMode override", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(configPath, JSON.stringify({ ios: { defaultMode: "slim" } }));

    const config = await loadConfig({ configPath, filesystem, systemStats: createStats() });
    expect(config.ios.defaultMode).toBe("slim");
  });

  it("a driver's config entry adds its keys to its platform's section: defaulted, taken from the file, refused by its validator, and unknown to a loader without the entry", async () => {
    const entry: DriverConfigEntry<{ readonly turbo: boolean }> = {
      platform: "android",
      defaults: { turbo: false },
      validators: { turbo: booleanValue },
    };
    const load = async (file: unknown, driverSections = [entry]) => {
      const filesystem = new MemoryFilesystem();
      const warn = vi.fn();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
      const config = await loadConfig({
        configPath,
        driverSections,
        filesystem,
        systemStats: createStats(),
        warn,
      });
      return { config, section: driverConfig(config, entry), warn };
    };

    const defaulted = await load({});
    const set = await load({ android: { turbo: true } });
    const unknown = await load({ android: { turbo: true } }, []);

    expect(defaulted.section.turbo).toBe(false);
    expect([set.section.turbo, set.warn.mock.calls]).toEqual([true, []]);
    await expect(load({ android: { turbo: "yes" } })).rejects.toThrow(
      'Invalid config value for "android.turbo"',
    );
    expect(unknown.warn).toHaveBeenCalledWith('Unknown config key: "android.turbo"');
    expect(unknown.config.android).toEqual({
      defaultModels: {},
      virtualDevices: true,
      virtualTags: [],
    });
    expect(set.config.ios).toEqual({
      defaultMode: "full",
      defaultModels: {},
      modes: ["slim", "full"],
      virtualDevices: true,
      virtualTags: [],
    });
  });

  it("loads android.defaultImageTag when it is a valid image tag, leaves it unset when absent, and refuses any other value naming the key and what it expects", async () => {
    const load = async (android: object) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify({ android }));
      return loadConfig({ configPath, filesystem, systemStats: createStats() });
    };

    expect((await load({ defaultImageTag: "google_apis_playstore" })).android.defaultImageTag).toBe(
      "google_apis_playstore",
    );
    expect((await load({})).android).not.toHaveProperty("defaultImageTag");
    for (const value of ["", "play store", "a".repeat(65), 7]) {
      await expect(load({ defaultImageTag: value }), JSON.stringify(value)).rejects.toThrow(
        "Invalid config value for \"android.defaultImageTag\": expected an image tag: 1 to 64 letters, digits, '_', '.' or '-'",
      );
    }
  });

  it("loads <platform>.virtualDevices as true when unset and false when set, refuses a value that is no list of backends, and ignores it with a warning on a gateway", async () => {
    const load = async (file: unknown, role: "gateway" | "worker" = "worker") => {
      const filesystem = new MemoryFilesystem();
      const warn = vi.fn();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
      const config = await loadConfig({
        configPath,
        filesystem,
        role,
        systemStats: createStats(),
        warn,
      });
      return { config, warn };
    };

    const unset = (await load({})).config;
    expect([unset.android.virtualDevices, unset.ios.virtualDevices]).toEqual([true, true]);
    const android = (await load({ android: { virtualDevices: false } })).config;
    expect([android.android.virtualDevices, android.ios.virtualDevices]).toEqual([false, true]);
    const ios = (await load({ ios: { virtualDevices: false } })).config;
    expect([ios.android.virtualDevices, ios.ios.virtualDevices]).toEqual([true, false]);
    for (const value of ["no", 0]) {
      await expect(load({ ios: { virtualDevices: value } }), String(value)).rejects.toThrow(
        'Invalid config value for "ios.virtualDevices": expected true, false, or a list of 1 to 4 backends',
      );
    }
    const gateway = await load({ ios: { virtualDevices: false } }, "gateway");
    expect(gateway.warn).toHaveBeenCalledWith(
      'Ignoring "ios": it configures a worker, and this daemon runs in gateway mode.',
    );
  });

  it("loads <platform>.virtualDevices as true, false or a list of 1 to 4 known backends of that platform in routing order, and refuses the rest with the message naming what is expected", async () => {
    const backends = [
      { id: "avd", platform: "android", virtual: { imageTags: true } },
      { id: "fake", platform: "android", virtual: { imageTags: false } },
      // why: ADR 0131 §5: a backend with no virtual part is always on, so `virtualDevices` never lists it.
      { id: "phones", platform: "android" },
      { id: "simctl", platform: "ios", virtual: { imageTags: false } },
      { id: "fakesim", platform: "ios", virtual: { imageTags: false } },
      { id: "devicectl", platform: "ios" },
    ] as const;
    const load = async (file: unknown) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
      return loadConfig({ backends, configPath, filesystem, systemStats: createStats() });
    };
    const shape = "expected true, false, or a list of 1 to 4 backends";
    const tables = [
      {
        accepted: [["avd"], ["avd", "fake"], ["fake", "avd"], ["fake"]],
        platform: "android",
        refused: [
          [["avd", "avd"], 'expected each backend once, "avd" is listed twice'],
          [["docker"], 'expected a backend this worker knows (avd, fake), not "docker"'],
          [["phones"], 'expected a backend this worker knows (avd, fake), not "phones"'],
          [["simctl"], 'expected a backend this worker knows (avd, fake), not "simctl"'],
        ],
      },
      {
        accepted: [["simctl"], ["simctl", "fakesim"], ["fakesim", "simctl"], ["fakesim"]],
        platform: "ios",
        refused: [
          [["simctl", "simctl"], 'expected each backend once, "simctl" is listed twice'],
          [["docker"], 'expected a backend this worker knows (simctl, fakesim), not "docker"'],
          [
            ["devicectl"],
            'expected a backend this worker knows (simctl, fakesim), not "devicectl"',
          ],
          [["avd"], 'expected a backend this worker knows (simctl, fakesim), not "avd"'],
        ],
      },
    ] as const;
    for (const { accepted, platform, refused } of tables) {
      for (const written of [undefined, true, false, ...accepted]) {
        const config = await load(
          written === undefined ? {} : { [platform]: { virtualDevices: written } },
        );
        expect(config[platform].virtualDevices, `${platform} ${JSON.stringify(written)}`).toEqual(
          written ?? true,
        );
      }
      const shaped = [[], "avd", [...accepted.flat(), "a", "b", "c"]];
      for (const written of shaped) {
        await expect(
          load({ [platform]: { virtualDevices: written } }),
          `${platform} ${JSON.stringify(written)}`,
        ).rejects.toThrow(`Invalid config value for "${platform}.virtualDevices": ${shape}`);
      }
      for (const [written, message] of refused) {
        await expect(
          load({ [platform]: { virtualDevices: written } }),
          `${platform} ${JSON.stringify(written)}`,
        ).rejects.toThrow(`Invalid config value for "${platform}.virtualDevices": ${message}`);
      }
    }
    for (const tag of ["fake", "emulator"]) {
      const config = await load({ android: { virtualTags: [tag] } });
      expect(config.android.virtualTags, tag).toEqual([tag]);
    }
  });

  it("loads ios.modes as both when unset, makes ios.defaultMode follow a one-mode list that leaves it unset, and ignores the key with a warning on a gateway", async () => {
    const load = async (file: unknown, role: "gateway" | "worker" = "worker") => {
      const filesystem = new MemoryFilesystem();
      const warn = vi.fn();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
      const config = await loadConfig({
        configPath,
        filesystem,
        role,
        systemStats: createStats(),
        warn,
      });
      return { config, warn };
    };

    const seen = async (ios: object) => {
      const { config } = await load({ ios });
      return [config.ios.modes, config.ios.defaultMode];
    };
    expect([
      await seen({}),
      await seen({ modes: ["full"] }),
      await seen({ modes: ["slim"] }),
      await seen({ modes: ["slim", "full"] }),
      await seen({ modes: ["slim", "full"], defaultMode: "slim" }),
      await seen({ defaultMode: "slim" }),
    ]).toEqual([
      [["slim", "full"], "full"],
      [["full"], "full"],
      [["slim"], "slim"],
      [["slim", "full"], "full"],
      [["slim", "full"], "slim"],
      [["slim", "full"], "slim"],
    ]);
    const gateway = await load({ ios: { modes: ["slim"] } }, "gateway");
    expect(gateway.warn).toHaveBeenCalledWith(
      'Ignoring "ios": it configures a worker, and this daemon runs in gateway mode.',
    );
  });

  it.each(["fast", "worker", true])(
    "rejects an ios.defaultMode of %j, naming the key",
    async (value) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(configPath, JSON.stringify({ ios: { defaultMode: value } }));

      await expect(
        loadConfig({ configPath, filesystem, systemStats: createStats() }),
      ).rejects.toThrow("ios.defaultMode");
    },
  );

  it.each(["ios", "android"] as const)(
    "%s.defaultModels defaults to no class having a list",
    async (platform) => {
      const config = await loadConfig({
        configPath,
        filesystem: new MemoryFilesystem(),
        systemStats: createStats(),
      });

      expect(config[platform].defaultModels).toEqual({});
    },
  );

  it.each([
    ["ios", "phone", "iPhone 15"],
    ["ios", "tablet", ["iPad (A16)", "iPad (10th generation)"]],
    ["android", "phone", "Pixel 7"],
    ["android", "tv", ["Television (4K)"]],
  ] as const)(
    "%s.defaultModels.%s accepts one model name or a list of them",
    async (platform, deviceClass, value) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/home/agent/.simlock");
      await filesystem.writeFileAtomic(
        configPath,
        JSON.stringify({ [platform]: { defaultModels: { [deviceClass]: value } } }),
      );

      const config = await loadConfig({ configPath, filesystem, systemStats: createStats() });

      expect(config[platform].defaultModels).toStrictEqual({
        [deviceClass]: typeof value === "string" ? [value] : value,
      });
    },
  );

  it.each([
    ["ios", { phone: "" }, "ios.defaultModels.phone"],
    ["ios", { phone: [] }, "ios.defaultModels.phone"],
    ["ios", { phone: ["iPhone 15", ""] }, "ios.defaultModels.phone"],
    ["ios", { phone: 15 }, "ios.defaultModels.phone"],
    ["ios", { phone: [15] }, "ios.defaultModels.phone"],
    ["ios", { phone: [["iPhone 15"]] }, "ios.defaultModels.phone"],
    ["ios", { mobile: "iPhone 15" }, "ios.defaultModels.mobile"],
    ["ios", { constructor: "iPhone 15" }, "ios.defaultModels.constructor"],
    ["android", { phone: [] }, "android.defaultModels.phone"],
    ["android", { fridge: "Pixel 8" }, "android.defaultModels.fridge"],
  ])("refuses %s.defaultModels %j, naming the key", async (platform, defaultModels, path) => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(configPath, JSON.stringify({ [platform]: { defaultModels } }));

    await expect(
      loadConfig({ configPath, filesystem, systemStats: createStats() }),
    ).rejects.toThrow(`Invalid config value for "${path}"`);
  });

  it("says what ios.defaultModels expects: a device class for a key, a name or a list of names for a value", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    const load = async (defaultModels: unknown) => {
      await filesystem.writeFileAtomic(configPath, JSON.stringify({ ios: { defaultModels } }));
      return loadConfig({ configPath, filesystem, systemStats: createStats() });
    };

    await expect(load({ mobile: "iPhone 15" })).rejects.toThrow(
      "expected a device class (phone, tablet, watch, tv, vision, auto, desktop)",
    );
    await expect(load({ phone: [] })).rejects.toThrow(
      "expected a model name or a non-empty list of model names",
    );
  });

  it("applies a file-level stalledTransition override", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(
      configPath,
      JSON.stringify({
        stalledTransition: { thresholdMultiplier: 5, minimumThresholdMs: 120_000 },
      }),
    );

    const config = await loadConfig({ configPath, filesystem, systemStats: createStats() });
    expect(config.stalledTransition).toEqual({
      thresholdMultiplier: 5,
      minimumThresholdMs: 120_000,
    });
  });

  it.each([
    [{ stalledTransition: { thresholdMultiplier: 0.5 } }, "stalledTransition.thresholdMultiplier"],
    [{ stalledTransition: { minimumThresholdMs: -1 } }, "stalledTransition.minimumThresholdMs"],
  ])("rejects invalid stalledTransition values in every field", async (contents, path) => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(configPath, JSON.stringify(contents));

    await expect(
      loadConfig({ configPath, filesystem, systemStats: createStats() }),
    ).rejects.toThrow(path);
  });

  it("defaults to no driver settings at all", async () => {
    const config = await loadConfig({
      configPath,
      filesystem: new MemoryFilesystem(),
      systemStats: createStats(),
    });

    expect(config.drivers).toEqual({});
  });

  it("keeps driver settings verbatim, including keys it has never heard of", async () => {
    const filesystem = new MemoryFilesystem();
    const warn = vi.fn();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(
      configPath,
      JSON.stringify({
        drivers: {
          ios: { deviceRoot: "/Volumes/scratch/simlock-ios" },
          android: { adbServerPort: 5038, headless: true, somethingOnlyTheDriverKnows: "yes" },
        },
      }),
    );

    const config = await loadConfig({ configPath, filesystem, systemStats: createStats(), warn });

    expect(config.drivers).toEqual({
      ios: { deviceRoot: "/Volumes/scratch/simlock-ios" },
      android: { adbServerPort: 5038, headless: true, somethingOnlyTheDriverKnows: "yes" },
    });
    // why: Warning about an unrecognised key here would mean the core knows which keys a
    // driver has, which is the whole thing this block is not allowed to know.
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads a driver setting at the dotted path `simlock config get` walks", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(
      configPath,
      JSON.stringify({ drivers: { ios: { deviceRoot: "/Volumes/scratch/simlock-ios" } } }),
    );

    const config = await loadConfig({ configPath, filesystem, systemStats: createStats() });

    expect(dottedValue(config, "drivers.ios.deviceRoot")).toBe("/Volumes/scratch/simlock-ios");
  });

  it("merges driver settings across layers key by key", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(
      configPath,
      JSON.stringify({
        drivers: { ios: { deviceRoot: "/from-file" }, android: { headless: true } },
      }),
    );

    const config = await loadConfig({
      configPath,
      filesystem,
      systemStats: createStats(),
      overrides: { drivers: { ios: { deviceRoot: "/from-override" } } },
    });

    expect(config.drivers).toEqual({
      ios: { deviceRoot: "/from-override" },
      android: { headless: true },
    });
  });

  it.each([
    [{ drivers: "everything" }, "drivers"],
    [{ drivers: { ios: "/Volumes/scratch" } }, "drivers.ios"],
    [{ drivers: { ios: { deviceRoot: { path: "/Volumes/scratch" } } } }, "drivers.ios.deviceRoot"],
    [{ drivers: { ios: { deviceRoot: ["/Volumes/scratch"] } } }, "drivers.ios.deviceRoot"],
  ])("rejects driver settings that are not plain scalars", async (contents, path) => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/home/agent/.simlock");
    await filesystem.writeFileAtomic(configPath, JSON.stringify(contents));

    await expect(
      loadConfig({ configPath, filesystem, systemStats: createStats() }),
    ).rejects.toThrow(path);
  });
});
