import { describe, expect, it } from "vitest";

import { loadConfig } from "../core/config/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { ANDROID_BACKENDS } from "../shared/android-backends/index.js";
import { backendDefinitions, driverConfigEntries } from "./index.js";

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
  it("holds the Android backends a gateway knows by name, and no other", () => {
    expect(backendDefinitions.map(({ id, platform }) => [platform, id])).toEqual(
      ANDROID_BACKENDS.map((id) => ["android", id]),
    );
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

  it("declares exactly one default backend for each platform it registers", () => {
    const platforms = [...new Set(backendDefinitions.map((definition) => definition.platform))];

    expect(
      platforms.map((platform) => [
        platform,
        backendDefinitions
          .filter((definition) => definition.platform === platform && definition.default === true)
          .map((definition) => definition.id),
      ]),
    ).toEqual([["android", ["avd"]]]);
  });
});
