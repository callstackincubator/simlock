import { describe, expect, it, vi } from "vitest";

import { driverConfig, loadConfig } from "../../core/config/index.js";
import { FakeSystemStats } from "../../ports/stats/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { adbDriverConfig, type AdbDriverConfig } from "./backends/adb/definition.js";
import { avdDriverConfig, type AvdDriverConfig } from "./backends/avd/definition.js";
import { androidDriverConfig, type AndroidDriverConfig } from "./definition.js";

const configPath = "/home/agent/.simlock/config.json";

async function load(file: unknown) {
  const filesystem = new MemoryFilesystem();
  const warn = vi.fn();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
  const config = await loadConfig({
    configPath,
    driverSections: [androidDriverConfig, avdDriverConfig, adbDriverConfig],
    filesystem,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
    warn,
  });
  const section = driverConfig(config, androidDriverConfig) as AndroidDriverConfig &
    AvdDriverConfig &
    AdbDriverConfig;
  return { section, warn };
}

const accepted = {
  bootTimeoutMs: 600_000,
  emulator: { audio: false, bootAnimation: false, gpu: "swiftshader_indirect", headless: true },
};
const defaults = { audio: true, bootAnimation: true, gpu: "host-if-usable", headless: true };

describe("the Android driver's keys of the android config section", () => {
  it("default android.bootTimeoutMs to 5 minutes and android.emulator to a launch with no window on the host GPU where it works (host-if-usable), with audio and the boot animation, and take each value a config file sets", async () => {
    const defaulted = await load({});
    const set = await load({ android: accepted });
    const headlessSet = async (headless: boolean) =>
      (await load({ android: { emulator: { headless } } })).section.emulator.headless;
    const gpuSet = async (gpu: string) =>
      (await load({ android: { emulator: { gpu } } })).section.emulator.gpu;

    expect(defaulted.section.bootTimeoutMs).toBe(300_000);
    expect(defaulted.section.emulator).toEqual(defaults);
    expect(defaulted.warn).not.toHaveBeenCalled();
    expect(set.section.bootTimeoutMs).toBe(600_000);
    expect(set.section.emulator).toEqual(accepted.emulator);
    expect(set.warn).not.toHaveBeenCalled();
    expect([await headlessSet(true), await headlessSet(false)]).toEqual([true, false]);
    expect([await gpuSet("auto"), await gpuSet("host"), await gpuSet("host-if-usable")]).toEqual([
      "auto",
      "host",
      "host-if-usable",
    ]);
  });

  it.each([
    ["android.emulator.headless", { headless: "yes" }],
    ["android.emulator.audio", { audio: 0 }],
    ["android.emulator.bootAnimation", { bootAnimation: "false" }],
    ["android.emulator.gpu", { gpu: "" }],
    ["android.emulator.gpu", { gpu: true }],
  ])("refuse a bad %s, naming the key: %j", async (key, emulator) => {
    await expect(load({ android: accepted })).resolves.toBeDefined();

    await expect(load({ android: { emulator } })).rejects.toThrow(
      `Invalid config value for "${key}"`,
    );
  });

  it("take android.emulator.cores as a positive integer, refuse anything else naming the key, and load with no cores when unset", async () => {
    for (const cores of [1, 2]) {
      expect((await load({ android: { emulator: { cores } } })).section.emulator.cores).toBe(cores);
    }
    for (const cores of [0, -1, 2.5, "abc", "2", true]) {
      await expect(load({ android: { emulator: { cores } } })).rejects.toThrow(
        'Invalid config value for "android.emulator.cores"',
      );
    }
    expect("cores" in (await load({})).section.emulator).toBe(false);
  });

  it("take android.dnsServers as 1 to 4 comma-separated IPv4 or IPv6 addresses, refuse anything else naming the key, and load with no dnsServers when unset", async () => {
    const taken = async (dnsServers: string) => {
      const { section, warn } = await load({ android: { dnsServers } });
      expect(warn).not.toHaveBeenCalled();
      return section.dnsServers;
    };
    expect(await taken("10.0.0.53")).toBe("10.0.0.53");
    expect(await taken("10.0.0.53, fd00::53")).toBe("10.0.0.53,fd00::53");
    expect(await taken("1.1.1.1,8.8.8.8,9.9.9.9,::1")).toBe("1.1.1.1,8.8.8.8,9.9.9.9,::1");
    for (const dnsServers of [
      "",
      " ",
      "dns.corp.example",
      "10.0.0.53,",
      "10.0.0.256",
      "fe80::1%lo0",
      "1.1.1.1,2.2.2.2,3.3.3.3,4.4.4.4,5.5.5.5",
      53,
      true,
      ["10.0.0.53"],
    ]) {
      await expect(load({ android: { dnsServers } })).rejects.toThrow(
        'Invalid config value for "android.dnsServers"',
      );
    }
    expect("dnsServers" in (await load({})).section).toBe(false);
  });

  it("warn about android.emulator.dnsServer as an unknown key and drop it, since the servers are set by android.dnsServers", async () => {
    const { section, warn } = await load({ android: { emulator: { dnsServer: "10.0.0.53" } } });

    expect(warn).toHaveBeenCalledWith('Unknown config key: "android.emulator.dnsServer"');
    expect(section.emulator).toEqual(defaults);
    expect("dnsServers" in section).toBe(false);
  });

  it.each([0, -1, "300000"])(
    "refuse a bad android.bootTimeoutMs, naming the key: %j",
    async (bootTimeoutMs) => {
      await expect(load({ android: { bootTimeoutMs } })).rejects.toThrow(
        'Invalid config value for "android.bootTimeoutMs"',
      );
    },
  );

  it("warn about an unknown key under android.emulator and drop it, keeping the defaults", async () => {
    const { section, warn } = await load({
      android: { emulator: { launchArgs: ["-port", "5554"] } },
    });

    expect(warn).toHaveBeenCalledWith('Unknown config key: "android.emulator.launchArgs"');
    expect(section.emulator).toEqual(defaults);
  });

  it("take android.networkDevices true or false, default it to false, and refuse a string naming the key", async () => {
    expect((await load({})).section.networkDevices).toBe(false);
    expect((await load({ android: { networkDevices: true } })).section.networkDevices).toBe(true);
    expect((await load({ android: { networkDevices: false } })).section.networkDevices).toBe(false);

    await expect(load({ android: { networkDevices: "yes" } })).rejects.toThrow(
      'Invalid config value for "android.networkDevices"',
    );
  });
});
