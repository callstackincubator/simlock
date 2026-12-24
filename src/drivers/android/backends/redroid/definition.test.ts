import { describe, expect, it } from "vitest";

import { driverConfig, loadConfig } from "../../../../core/config/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { FakeSystemStats } from "../../../../ports/stats/index.js";
import { redroidBackendDefinition, redroidDriverConfig } from "./definition.js";

const configPath = "/home/agent/.simlock/config.json";

async function load(redroid: unknown) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify({ android: { redroid } }));
  const config = await loadConfig({
    configPath,
    driverSections: [redroidDriverConfig],
    filesystem,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
  });
  return driverConfig(config, redroidDriverConfig).redroid;
}

describe("the android.redroid settings", () => {
  it("take a Docker context or a host, never both, with limits and a size per device, and refuse the rest naming the key", async () => {
    await expect(load({ context: "colima", cpus: 2.5, memoryMiB: 2048 })).resolves.toEqual({
      bytesPerDevice: 1024 ** 3,
      context: "colima",
      cpus: 2.5,
      memoryMiB: 2048,
    });
    await expect(load({ host: "unix:///var/run/docker.sock", bytesPerDevice: 5 })).resolves.toEqual(
      { bytesPerDevice: 5, host: "unix:///var/run/docker.sock" },
    );

    // why: I9: the capacity strategy counts a Redroid device at this figure, so the definition quotes it from the section the loader built.
    const quoted = async (redroid: unknown) =>
      redroidBackendDefinition.virtual?.bytesPerDevice?.({ redroid: await load(redroid) });
    await expect(quoted({})).resolves.toBe(1024 ** 3);
    await expect(quoted({ bytesPerDevice: 5 })).resolves.toBe(5);

    const atTheBound: readonly (readonly [unknown, object])[] = [
      [{ context: "a".repeat(64) }, { context: "a".repeat(64) }],
      [{ host: `tcp://${"a".repeat(506)}` }, { host: `tcp://${"a".repeat(506)}` }],
      [{ host: "npipe:////./pipe/docker_engine" }, { host: "npipe:////./pipe/docker_engine" }],
      [{ memoryMiB: 512 }, { memoryMiB: 512 }],
      [{ cpus: 0.5 }, { cpus: 0.5 }],
    ];
    for (const [written, expected] of atTheBound) {
      await expect(load(written), JSON.stringify(written)).resolves.toMatchObject(expected);
    }

    const refused: readonly (readonly [unknown, string])[] = [
      [
        { context: "colima", host: "unix:///x.sock" },
        'Invalid config value for "android.redroid": expected context or host, not both',
      ],
      [{ context: "has space" }, 'Invalid config value for "android.redroid.context"'],
      [{ context: "a".repeat(65) }, 'Invalid config value for "android.redroid.context"'],
      [{ host: "http://x" }, 'Invalid config value for "android.redroid.host"'],
      [{ host: `tcp://${"a".repeat(512)}` }, 'Invalid config value for "android.redroid.host"'],
      [{ cpus: 0 }, 'Invalid config value for "android.redroid.cpus"'],
      [{ memoryMiB: 511 }, 'Invalid config value for "android.redroid.memoryMiB"'],
      [{ memoryMiB: 600.5 }, 'Invalid config value for "android.redroid.memoryMiB"'],
      [{ bytesPerDevice: 0 }, 'Invalid config value for "android.redroid.bytesPerDevice"'],
    ];
    for (const [written, message] of refused) {
      await expect(load(written), JSON.stringify(written)).rejects.toThrow(message);
    }
  });
});

// why: I14: the tunnel's and catalog's refusal text names a Redroid device by the noun this definition declares, so a definition without it would fall back to the generic words.
describe("the redroid backend definition", () => {
  it("declares the noun its devices go by in a refusal", () => {
    expect(redroidBackendDefinition.deviceNoun).toBe("a Redroid device");
  });
});
