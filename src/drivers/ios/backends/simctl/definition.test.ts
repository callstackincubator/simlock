import { describe, expect, it, vi } from "vitest";

import {
  driverConfig,
  loadConfig,
  loadConfigWithDefaults,
  type ConfigDrop,
  type ConfigRename,
} from "../../../../core/config/index.js";
import { FakeSystemStats } from "../../../../ports/stats/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { FakeSimslim, slimServicesOf, startFakeSimslim } from "../../../../simslim/testing.js";
import { simctlDriverConfig } from "./definition.js";

const configPath = "/home/agent/.simlock/config.json";

async function load(file: unknown, overrides?: unknown) {
  const filesystem = new MemoryFilesystem();
  const warn = vi.fn();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
  const config = await loadConfig({
    configPath,
    driverSections: [simctlDriverConfig],
    filesystem,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
    warn,
    ...(overrides === undefined ? {} : { overrides: overrides as never }),
  });
  return { section: driverConfig(config, simctlDriverConfig), warn };
}

const accepted = {
  full: { bootTimeoutMs: 400_000 },
  simulator: { audio: false, createTimeoutMs: 90_000, headless: false, maxConcurrentBoots: 2 },
  slim: { bootTimeoutMs: 900_000, except: ["logging", "diagnostics"] },
};

describe("the simulator backend's keys of the ios config section", () => {
  it("default to a 5 minute full boot deadline, a 10 minute slim boot deadline with no `except` list, audio on and headless, and take each value a config file sets", async () => {
    const defaulted = await load({});
    const set = await load({ ios: accepted });

    expect(defaulted.section.full).toEqual({ bootTimeoutMs: 300_000 });
    expect(defaulted.section.slim).toEqual({ bootTimeoutMs: 600_000 });
    expect(defaulted.section.simulator).toEqual({
      audio: true,
      createTimeoutMs: 30_000,
      headless: true,
      maxConcurrentBoots: 1,
    });
    expect(defaulted.warn).not.toHaveBeenCalled();
    expect(set.section.full).toEqual(accepted.full);
    expect(set.section.slim).toEqual(accepted.slim);
    expect(set.section.simulator).toEqual(accepted.simulator);
    expect(set.warn).not.toHaveBeenCalled();
    for (const maxConcurrentBoots of [1, 2, 100]) {
      const kept = await load({ ios: { simulator: { maxConcurrentBoots } } });
      expect(kept.section.simulator.maxConcurrentBoots).toBe(maxConcurrentBoots);
    }
  });

  it.each([
    ["ios.slim.bootTimeoutMs", { slim: { bootTimeoutMs: 0 } }],
    ["ios.slim.bootTimeoutMs", { slim: { bootTimeoutMs: -1 } }],
    ["ios.slim.bootTimeoutMs", { slim: { bootTimeoutMs: "600000" } }],
    ["ios.slim.except", { slim: { except: "logging" } }],
    ["ios.slim.except", { slim: { except: [1, 2] } }],
    ["ios.slim.except", { slim: { except: [""] } }],
    ["ios.simulator.audio", { simulator: { audio: "no" } }],
    ["ios.simulator.headless", { simulator: { headless: "no" } }],
    ["ios.simulator.createTimeoutMs", { simulator: { createTimeoutMs: 0 } }],
    ["ios.simulator.maxConcurrentBoots", { simulator: { maxConcurrentBoots: 0 } }],
    ["ios.simulator.maxConcurrentBoots", { simulator: { maxConcurrentBoots: -1 } }],
    ["ios.simulator.maxConcurrentBoots", { simulator: { maxConcurrentBoots: 1.5 } }],
    ["ios.simulator.maxConcurrentBoots", { simulator: { maxConcurrentBoots: "2" } }],
    ["ios.full.bootTimeoutMs", { full: { bootTimeoutMs: 0 } }],
    ["ios.full.bootTimeoutMs", { full: { bootTimeoutMs: -1 } }],
    ["ios.full.bootTimeoutMs", { full: { bootTimeoutMs: "300000" } }],
  ])("refuse a bad %s, naming the key: %j", async (key, ios) => {
    await expect(load({ ios: accepted })).resolves.toBeDefined();

    await expect(load({ ios })).rejects.toThrow(`Invalid config value for "${key}"`);
  });

  it("load ios.sandbox with the sandbox off and the dev-server ports by default, and take what a config file sets, keeping a repeated port once", async () => {
    const defaulted = await load({});
    const set = await load({
      ios: { sandbox: { enabled: true, reversePorts: [8081, 3000, 8081, 65535, 1] } },
    });

    expect(defaulted.section.sandbox).toEqual({
      enabled: false,
      reversePorts: [3000, 4200, 5173, 8080, 8081, 8097, 19000, 19001, 19002, 19006],
    });
    expect(set.section.sandbox).toEqual({ enabled: true, reversePorts: [8081, 3000, 65535, 1] });
  });

  it.each([
    ["ios.sandbox.enabled", { sandbox: { enabled: "yes" } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: [] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: [0] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: [70000] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: [65536] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: [80.5] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: ["8081"] } }],
    ["ios.sandbox.reversePorts", { sandbox: { reversePorts: 8081 } }],
    [
      "ios.sandbox.reversePorts",
      { sandbox: { reversePorts: Array.from({ length: 101 }, (_, index) => index + 1) } },
    ],
  ])("refuse a bad %s, naming the key: %j", async (key, ios) => {
    await expect(load({ ios })).rejects.toThrow(`Invalid config value for "${key}"`);
  });

  it.each([
    ["ios.slim.enabled", { slim: { enabled: true } }],
    ["ios.slim.turboMode", { slim: { turboMode: true } }],
    ["ios.simulator.window", { simulator: { window: true } }],
  ])("warn about the unknown key %s and drop it, keeping the defaults", async (key, ios) => {
    const { section, warn } = await load({ ios });

    expect(warn).toHaveBeenCalledWith(`Unknown config key: "${key}"`);
    expect(section.slim).toEqual({ bootTimeoutMs: 600_000 });
    expect(section.simulator).toEqual({
      audio: true,
      createTimeoutMs: 30_000,
      headless: true,
      maxConcurrentBoots: 1,
    });
  });
});

describe("the iOS driver's ios.slim.keep and ios.slim.exclude", () => {
  const bothLists = (names: string) =>
    `Invalid config value for "ios.slim": expected no service in both ios.slim.keep and ios.slim.exclude (${names})`;

  it("load as lists of service names, and fail the load for a name in both lists or a value that is no list of names", async () => {
    const both = await load({
      ios: { slim: { keep: ["com.apple.apsd"], exclude: ["com.apple.diagnosticd"] } },
    });
    expect(both.section.slim).toEqual({
      bootTimeoutMs: 600_000,
      exclude: ["com.apple.diagnosticd"],
      keep: ["com.apple.apsd"],
    });
    expect(both.warn).not.toHaveBeenCalled();
    expect((await load({ ios: { slim: { keep: [] } } })).section.slim.keep).toEqual([]);
    expect((await load({ ios: { slim: { exclude: ["a", "a"] } } })).section.slim.exclude).toEqual([
      "a",
      "a",
    ]);

    const refused = [
      [{ ios: { slim: { keep: ["x", "y"], exclude: ["y", "x", "z"] } } }, bothLists("x, y")],
      [{ ios: { slim: { keep: ["x"] } } }, bothLists("x"), { ios: { slim: { exclude: ["x"] } } }],
      [
        { ios: { slim: { exclude: "com.apple.diagnosticd" } } },
        'Invalid config value for "ios.slim.exclude": expected an array of strings',
      ],
      [
        { ios: { slim: { exclude: [""] } } },
        'Invalid config value for "ios.slim.exclude": expected an array of strings',
      ],
    ] as const;
    for (const [file, message, overrides] of refused) {
      await expect(load(file, overrides), message).rejects.toThrow(message);
    }
  });
});

describe("a config.json with the old names ios.slim.categories and ios.slim.include", () => {
  // why: spelled out, not imported: the 16 categories as they were at the rename.
  const all = (
    "widgets siri search icloud store pim web family health photos apps messaging " +
    "connectivity telemetry mdm other"
  ).split(" ");
  const allBut = (...names: readonly string[]) => all.filter((name) => !names.includes(name));
  const apsd = "com.apple.apsd";
  const diagnosticd = "com.apple.diagnosticd";
  const categoriesRenamed = { from: "ios.slim.categories", to: "ios.slim.except" };
  const includeRenamed = { from: "ios.slim.include", to: "ios.slim.keep" };

  /** why: a category left on keeps a service it shares with a slimmed one, which the old `categories` turned off (ADR 0133). */
  const labelsOf = (names: readonly string[]) => {
    const kept = new Set(allBut(...names).flatMap(slimServicesOf));
    return names.flatMap(slimServicesOf).filter((label) => !kept.has(label));
  };

  const rows: readonly {
    readonly name: string;
    readonly file: Readonly<Record<string, unknown>>;
    readonly slim: Readonly<Record<string, unknown>>;
    readonly renamed?: readonly ConfigRename[];
    readonly dropped?: readonly ConfigDrop[];
    /** why: the services a slim boot turns off with this file. */
    readonly off: readonly string[];
  }[] = [
    { name: "no list", file: {}, slim: {}, off: labelsOf(all) },
    {
      name: "two categories",
      file: { categories: ["siri", "store"] },
      slim: { except: allBut("siri", "store") },
      renamed: [categoriesRenamed],
      off: labelsOf(["siri", "store"]),
    },
    {
      name: "an empty list",
      file: { categories: [] },
      slim: { except: all },
      renamed: [categoriesRenamed],
      off: [],
    },
    {
      name: "a name no category has",
      file: { categories: ["siri", "nope", "nope"] },
      slim: { except: allBut("siri") },
      renamed: [categoriesRenamed],
      dropped: [{ key: "ios.slim.categories.nope", reason: "no slim category has this name" }],
      off: labelsOf(["siri"]),
    },
    {
      name: "a long name no category has, cut in the log",
      file: { categories: ["siri", "x".repeat(300)] },
      slim: { except: allBut("siri") },
      renamed: [categoriesRenamed],
      dropped: [
        {
          key: `ios.slim.categories.${"x".repeat(64)}`,
          reason: "no slim category has this name",
        },
      ],
      off: labelsOf(["siri"]),
    },
    {
      name: "both names of both settings",
      file: { categories: ["siri"], except: allBut("mdm"), include: [apsd], keep: [] },
      slim: { except: allBut("mdm"), keep: [] },
      dropped: [
        { key: "ios.slim.categories", reason: "ios.slim.except is set too" },
        { key: "ios.slim.include", reason: "ios.slim.keep is set too" },
      ],
      off: labelsOf(["mdm"]),
    },
    {
      name: "a kept service",
      file: { include: [apsd] },
      slim: { keep: [apsd] },
      renamed: [includeRenamed],
      off: labelsOf(all).filter((label) => label !== apsd),
    },
    {
      name: "exclude and a boot limit",
      file: { categories: ["mdm"], exclude: [diagnosticd], bootTimeoutMs: 700_000 },
      slim: { except: allBut("mdm"), exclude: [diagnosticd], bootTimeoutMs: 700_000 },
      renamed: [categoriesRenamed],
      off: [...labelsOf(["mdm"]), diagnosticd],
    },
  ];

  it.each(rows)(
    "gives the new settings and a slim boot turns off the services the file asked for: $name",
    async ({ file, slim, renamed = [], dropped = [], off }) => {
      const files = new MemoryFilesystem();
      await files.mkdirp("/home/agent/.simlock");
      await files.writeFileAtomic(configPath, JSON.stringify({ ios: { slim: file } }));
      const warn = vi.fn();
      const loaded = await loadConfigWithDefaults({
        configPath,
        driverSections: [simctlDriverConfig],
        filesystem: files,
        systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
        warn,
      });
      const section = driverConfig(loaded.config, simctlDriverConfig);

      expect(section.slim).toEqual({ bootTimeoutMs: 600_000, ...slim });
      expect({ renamed: loaded.renamed, dropped: loaded.dropped }).toEqual({ renamed, dropped });
      expect(warn).not.toHaveBeenCalled();

      const { program, simslim } = await startFakeSimslim({ settings: section.slim });
      const udid = "00000000-0000-0000-0000-000000000001";
      const settingsFile = FakeSimslim.settingsFile(udid);
      await simslim.write({ deviceSet: undefined, except: [], needs: [], settingsFile, udid });
      const written = Object.fromEntries(await program.services(udid));
      const turnedOff = Object.keys(written).filter((label) => written[label] === true);
      expect(turnedOff.sort()).toEqual([...new Set(off)].sort());
    },
  );

  it.each([
    ["text", "siri"],
    ["a list that holds a number", ["siri", 1]],
    ["a list that holds an empty text", ["siri", ""]],
    ["null", null],
  ])("refuses the start for %s, by the new name", async (_name, value) => {
    await expect(load({ ios: { slim: { categories: ["siri"] } } })).resolves.toBeDefined();

    await expect(load({ ios: { slim: { categories: value } } })).rejects.toThrow(
      'Invalid config value for "ios.slim.except": expected an array of strings (config.json sets it as ios.slim.categories)',
    );
  });

  it("refuses the start for a service in both an old include and exclude, naming both settings", async () => {
    await expect(load({ ios: { slim: { include: [apsd], exclude: [apsd] } } })).rejects.toThrow(
      `Invalid config value for "ios.slim": expected no service in both ios.slim.keep and ios.slim.exclude (${apsd})`,
    );
  });
});
