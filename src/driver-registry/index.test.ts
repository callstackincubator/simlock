import { describe, expect, it } from "vitest";

import { loadConfig } from "../core/config/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import {
  backendDefinitions,
  componentForOf,
  driverConfigEntries,
  requiredBackendOf,
} from "./index.js";

const configPath = "/home/agent/.simlock/config.json";

async function load(file: unknown) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
  return await loadConfig({
    backends: backendDefinitions,
    configPath,
    driverSections: driverConfigEntries,
    filesystem,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
  });
}

describe("the backend registry the config loader reads", () => {
  it("tells the gateway which backend a request names, whether it takes an image tag, and that a phone's backend is no name", () => {
    const requiredBackend = requiredBackendOf();

    expect([
      requiredBackend("android", ["lab", "avd"]),
      requiredBackend("android", ["redroid"]),
      requiredBackend("ios", ["simctl"]),
      requiredBackend("android", ["adb"]),
      requiredBackend("ios", ["avd"]),
      requiredBackend("android", undefined),
    ]).toEqual([
      { id: "avd", imageTags: true },
      { id: "redroid", imageTags: false },
      { id: "simctl", imageTags: false },
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("lists avd and redroid in android.virtualDevices in either order, and names both when it refuses an unknown id", async () => {
    for (const list of [["avd", "redroid"], ["redroid", "avd"], ["redroid"]]) {
      const config = await load({ android: { virtualDevices: list } });
      expect(config.android.virtualDevices, JSON.stringify(list)).toEqual(list);
    }

    await expect(load({ android: { virtualDevices: ["docker"] } })).rejects.toThrow(
      'Invalid config value for "android.virtualDevices": expected a backend this worker knows (avd, redroid), not "docker"',
    );
  });

  it("lists simctl in ios.virtualDevices, and refuses devicectl, which makes no simulator, and an unknown id, naming the one backend it knows", async () => {
    const config = await load({ ios: { virtualDevices: ["simctl"] } });
    expect(config.ios.virtualDevices).toEqual(["simctl"]);

    for (const id of ["devicectl", "docker"]) {
      await expect(load({ ios: { virtualDevices: [id] } }), id).rejects.toThrow(
        `Invalid config value for "ios.virtualDevices": expected a backend this worker knows (simctl), not "${id}"`,
      );
    }
  });

  it("declares exactly one default backend for each platform it registers", () => {
    const platforms = [...new Set(backendDefinitions.map((definition) => definition.platform))];

    expect(
      platforms.map((platform) => [
        platform,
        backendDefinitions
          .filter((definition) => definition.platform === platform && definition.default === true)
          .map((definition) => definition.id),
      ]),
    ).toEqual([
      ["android", ["avd"]],
      ["ios", ["simctl"]],
    ]);
  });

  it("names a request's component by the backend it requires: redroid's image by level, any other request by its version, and a module's own backend by its own id", () => {
    const componentFor = componentForOf();
    expect([
      componentFor("android", ["redroid"], "33"),
      componentFor("android", ["avd"], "34"),
      componentFor("android", undefined, "34"),
      componentFor("ios", ["redroid"], "18.4"),
      componentFor("ios", ["simctl"], "18.4"),
    ]).toEqual(["redroid-33", "34", "34", "18.4", "18.4"]);

    const own = componentForOf([
      {
        definition: {
          id: "microvm",
          platform: "ios",
          virtual: {
            components: {
              idFor: (version) => `microvm-${version}`,
              owns: (id) => id.startsWith("microvm-"),
              ownsReceipt: () => false,
              versionOf: (id) => id.slice("microvm-".length),
            },
            imageTags: false,
          },
        },
      },
    ]);
    expect(own("ios", ["microvm"], "18.4")).toBe("microvm-18.4");
    expect(own("android", ["redroid"], "33")).toBe("33");
  });
});
