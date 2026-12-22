import { describe, expect, it, vi } from "vitest";

import { OPERATIONS } from "../contract/operations/index.js";
import { type Config, loadConfig } from "../core/config/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { agentDeviceDescriptor } from "./definition.js";

const configPath = "/home/agent/.simlock/config.json";

async function loadWith(
  contents: unknown,
  warn?: (message: string) => void,
  role?: "gateway",
): Promise<Config> {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(contents));
  return loadConfig({
    configPath,
    filesystem,
    modules: [
      {
        ...agentDeviceDescriptor.config,
        ...(agentDeviceDescriptor.enabledByDefault === undefined
          ? {}
          : { enabledByDefault: agentDeviceDescriptor.enabledByDefault }),
        name: agentDeviceDescriptor.name,
      },
    ],
    ...(role === undefined ? {} : { role }),
    systemStats: new FakeSystemStats({ cpuCount: 4, totalRamBytes: 16 * 1024 ** 3 }),
    ...(warn === undefined ? {} : { warn }),
  });
}

function section(config: Config): Record<string, unknown> | undefined {
  return (config.capabilities as Record<string, Record<string, unknown> | undefined>)[
    "agent-device"
  ];
}

describe("agent-device's definition: capabilities.agent-device config", () => {
  it("defaults capabilities.agent-device.enabled to true on a standalone worker and false on a joined worker and a gateway, with command agent-device and leaseTtlCapMs unset", async () => {
    const joined = { gateway: { token: "join-secret", url: "wss://fleet.example" } };

    expect(section(await loadWith({}))).toEqual({ command: "agent-device", enabled: true });
    expect(
      section(await loadWith({ capabilities: { "agent-device": { enabled: false } } })),
    ).toEqual({ command: "agent-device", enabled: false });
    expect(section(await loadWith(joined))).toEqual({ command: "agent-device", enabled: false });
    expect(section(await loadWith({}, undefined, "gateway"))).toEqual({
      command: "agent-device",
      enabled: false,
    });
  });

  it("keeps an explicit capabilities.agent-device section", async () => {
    const config = await loadWith({
      capabilities: {
        "agent-device": { command: "/opt/ad/bin/agent-device", enabled: true },
      },
    });

    expect(section(config)).toEqual({ command: "/opt/ad/bin/agent-device", enabled: true });
  });

  it.each([
    ["an empty string", ""],
    ["a number", 7],
  ])("refuses capabilities.agent-device.command as %s, naming the key", async (_case, command) => {
    await expect(
      loadWith({ capabilities: { "agent-device": { command: "agent-device" } } }),
    ).resolves.toBeDefined();

    await expect(loadWith({ capabilities: { "agent-device": { command } } })).rejects.toThrow(
      "capabilities.agent-device.command",
    );
  });

  it("keeps capabilities.agent-device.iosRunnerIdleStopMs when it is an integer between 0 and 2147483647, and refuses anything else naming the key and the range", async () => {
    for (const value of [0, 1, 600_000, 2_147_483_647]) {
      const config = await loadWith({
        capabilities: { "agent-device": { iosRunnerIdleStopMs: value } },
      });
      expect(section(config)?.["iosRunnerIdleStopMs"]).toBe(value);
    }
    expect(section(await loadWith({}))).not.toHaveProperty("iosRunnerIdleStopMs");

    for (const value of [2_147_483_648, -1, 1.5, "600000"]) {
      await expect(
        loadWith({ capabilities: { "agent-device": { iosRunnerIdleStopMs: value } } }),
      ).rejects.toThrow(
        'Invalid config value for "capabilities.agent-device.iosRunnerIdleStopMs": expected an integer between 0 and 2147483647',
      );
    }
  });

  it("keeps capabilities.agent-device.home when it is an absolute path, and refuses anything else naming the key (#2392)", async () => {
    const config = await loadWith({
      capabilities: { "agent-device": { home: "/opt/agent-device-home" } },
    });
    expect(section(config)?.["home"]).toBe("/opt/agent-device-home");
    expect(section(await loadWith({}))).not.toHaveProperty("home");

    for (const value of ["agent-device-home", "~/.agent-device", "", 7]) {
      await expect(loadWith({ capabilities: { "agent-device": { home: value } } })).rejects.toThrow(
        'Invalid config value for "capabilities.agent-device.home": expected an absolute path',
      );
    }
  });

  it("accepts capabilities.agent-device.leaseTtlCapMs of 5000 and of lease.maxTtlMs", async () => {
    const lowest = await loadWith({ capabilities: { "agent-device": { leaseTtlCapMs: 5_000 } } });
    const highest = await loadWith({
      capabilities: { "agent-device": { leaseTtlCapMs: 7_200_000 } },
      lease: { maxTtlMs: 7_200_000 },
    });

    expect(section(lowest)?.["leaseTtlCapMs"]).toBe(5_000);
    expect(section(highest)?.["leaseTtlCapMs"]).toBe(7_200_000);
  });

  it.each([
    ["4999", 4_999],
    ["a fraction", 5_000.5],
  ])(
    "refuses capabilities.agent-device.leaseTtlCapMs of %s, naming the key",
    async (_case, cap) => {
      await expect(
        loadWith({ capabilities: { "agent-device": { leaseTtlCapMs: 5_000 } } }),
      ).resolves.toBeDefined();

      await expect(
        loadWith({ capabilities: { "agent-device": { leaseTtlCapMs: cap } } }),
      ).rejects.toThrow("capabilities.agent-device.leaseTtlCapMs");
    },
  );

  it("refuses capabilities.agent-device.leaseTtlCapMs above lease.maxTtlMs with `expected at most lease.maxTtlMs`", async () => {
    await expect(
      loadWith({ capabilities: { "agent-device": { leaseTtlCapMs: 14_400_000 } } }),
    ).resolves.toBeDefined();

    await expect(
      loadWith({ capabilities: { "agent-device": { leaseTtlCapMs: 14_400_001 } } }),
    ).rejects.toThrow(
      'Invalid config value for "capabilities.agent-device.leaseTtlCapMs": expected at most lease.maxTtlMs',
    );
  });

  it("a loaded config parsed through configSchema keeps the section", async () => {
    const config = await loadWith({
      capabilities: { "agent-device": { command: "ad", enabled: true } },
    });

    const parsed = OPERATIONS["config.get"].output.parse(config) as unknown as Config;
    expect(section(parsed)).toMatchObject({ command: "ad", enabled: true });
    expect(parsed).not.toHaveProperty("agentDevice");
  });

  it("on a gateway, reads enabled and leaseTtlCapMs without a warning, and warns that it ignores command with the generic text", async () => {
    const warn = vi.fn();

    const config = await loadWith(
      {
        capabilities: { "agent-device": { enabled: true, leaseTtlCapMs: 10_000 } },
      },
      warn,
      "gateway",
    );
    expect(section(config)).toMatchObject({ enabled: true, leaseTtlCapMs: 10_000 });
    expect(warn).not.toHaveBeenCalled();

    await loadWith({ capabilities: { "agent-device": { command: "elsewhere" } } }, warn, "gateway");
    expect(warn).toHaveBeenCalledWith(
      'Ignoring "capabilities.agent-device.command": it configures a worker, and this daemon runs in gateway mode.',
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Ignoring "capabilities.agent-device"'),
    );
  });

  it("refuses the old top-level agentDevice key as unknown, and leaves agent-device at its default", async () => {
    const warn = vi.fn();

    const config = await loadWith({ agentDevice: { enabled: true } }, warn);

    expect(warn).toHaveBeenCalledWith('Unknown config key: "agentDevice"');
    expect(section(config)?.["enabled"]).toBe(true);
  });
});
