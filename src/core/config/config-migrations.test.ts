import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { booleanValue } from "../../shared/validation/index.js";
import {
  applyConfigChange,
  type ConfigMigration,
  type DriverConfigEntry,
  loadConfigWithDefaults,
  checkChangeKeys,
  saveConfigFile,
} from "./index.js";
import { migrateConfig } from "./config-migrations.js";
import { configPath, createStats } from "./test-config.js";

const rename = (from: string, to: string): ConfigMigration => ({
  migrate(section) {
    if (!Object.hasOwn(section, from)) return undefined;
    const { [from]: moved, ...rest } = section;
    return { section: { ...rest, [to]: moved }, renamed: [{ from, to }], dropped: [] };
  },
});

async function load(
  file: unknown,
  options: Partial<Parameters<typeof loadConfigWithDefaults>[0]> = {},
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(file));
  return loadConfigWithDefaults({ configPath, filesystem, systemStats: createStats(), ...options });
}

// why: pure logic with many cases (the carry-over of core's ten old names and the driver and module lists), which the loader's own answer shows only through whole loads.
describe("config migrations (ADR 0132)", () => {
  it("a driver entry's migration renames inside its own section only, and is reported with the platform", async () => {
    const entry: DriverConfigEntry = {
      platform: "android",
      defaults: { next: false },
      validators: { next: booleanValue },
      migrations: [rename("old", "next")],
    };
    const warn = vi.fn();

    const loaded = await load(
      { android: { old: true }, ios: { old: true } },
      {
        driverSections: [entry],
        warn,
      },
    );

    expect((loaded.config.android as unknown as { next: boolean }).next).toBe(true);
    expect(loaded.renamed).toEqual([{ from: "android.old", to: "android.next" }]);
    expect(warn).toHaveBeenCalledWith('Unknown config key: "ios.old"');
    expect(warn).not.toHaveBeenCalledWith('Unknown config key: "android.old"');
  });

  it("a module entry's migration runs on capabilities.<name>, and two migrations of one entry run in order", () => {
    const moved = migrateConfig(
      { capabilities: { thing: { a: 1 } } },
      {
        modules: [
          {
            name: "thing",
            validator: (value) => value,
            defaults: {},
            gatewayKeys: [],
            migrations: [rename("a", "b"), rename("b", "c")],
          },
        ],
      },
    );

    expect(moved.file).toEqual({ capabilities: { thing: { c: 1 } } });
    expect(moved.renamed).toEqual([
      { from: "capabilities.thing.a", to: "capabilities.thing.b" },
      { from: "capabilities.thing.b", to: "capabilities.thing.c" },
    ]);
  });

  it("hands no migration a section that is not an object, and the loader refuses the value", async () => {
    const migrate = vi.fn();
    const entry: DriverConfigEntry = {
      platform: "android",
      defaults: {},
      validators: {},
      migrations: [{ migrate }],
    };

    await expect(load({ android: 5 }, { driverSections: [entry] })).rejects.toThrow(
      'Invalid config value for "android"',
    );
    expect(migrate).not.toHaveBeenCalled();
  });

  it("carries all ten old names of core over beside their new names, naming each loser, and a second run changes nothing", () => {
    const file = {
      limits: {
        maxRunning: 1,
        ios: { maxDevices: 1, maxRunning: 1 },
        android: { maxDevices: 1, maxRunning: 1 },
      },
      ramBudget: {
        iosBytesPerDevice: 1,
        iosSlimBytesPerDevice: 1,
        androidBytesPerDevice: 1,
        androidSlimBytesPerDevice: 1,
      },
      eventLog: { rotateBytes: 1 },
      capacity: {
        config: {
          limits: {
            maxRunning: 2,
            ios: { maxDevices: 2, maxRunning: 2 },
            android: { maxDevices: 2, maxRunning: 2 },
          },
          ramBudget: {
            iosBytesPerDevice: 2,
            iosSlimBytesPerDevice: 2,
            androidBytesPerDevice: 2,
            androidSlimBytesPerDevice: 2,
          },
        },
      },
    };

    const first = migrateConfig(file, {});

    expect(first.dropped.map((drop) => drop.key)).toEqual([
      "limits.maxRunning",
      "limits.ios.maxDevices",
      "limits.ios.maxRunning",
      "limits.android.maxDevices",
      "limits.android.maxRunning",
      "ramBudget.iosBytesPerDevice",
      "ramBudget.iosSlimBytesPerDevice",
      "ramBudget.androidBytesPerDevice",
      "ramBudget.androidSlimBytesPerDevice",
      "eventLog.rotateBytes",
    ]);
    expect(first.renamed).toEqual([]);
    expect(first.file).toMatchObject({ capacity: { config: { limits: { maxRunning: 2 } } } });
    expect(migrateConfig(first.file, {})).toEqual({ file: first.file, renamed: [], dropped: [] });
  });

  it("moves a limits value that is not an object whole when capacity.config has none, so validation refuses it under the new name", async () => {
    expect(migrateConfig({ limits: 5 }, {}).file).toEqual({
      capacity: { config: { limits: 5 } },
    });
    expect(
      migrateConfig({ limits: 5, capacity: { config: { limits: { maxRunning: 2 } } } }, {}).dropped,
    ).toEqual([{ key: "limits", reason: "capacity.config.limits is set too" }]);
    const odd = { limits: { maxRunning: 2 }, capacity: 3 };
    expect(migrateConfig(odd, {}).file).toEqual(odd);
  });

  it("refuses, before reading the file, a change whose keys alone make a migration act", () => {
    expect(() => checkChangeKeys({ set: { "limits.maxRunning": 4 }, unset: [] }, {})).toThrow(
      'Invalid config after setting limits.maxRunning: Unknown config key: "limits"',
    );
    expect(() =>
      checkChangeKeys({ set: {}, unset: ["eventLog.rotateBytes", "ramBudget.x"] }, {}),
    ).toThrow('Unknown config key: "ramBudget"; Unknown config key: "eventLog.rotateBytes"');
    expect(() => checkChangeKeys({ set: { "log.level": "warn" }, unset: [] }, {})).not.toThrow();
  });

  it("a change on a file with old names is made on the carried-over file", () => {
    const { file, removed } = applyConfigChange(
      { limits: { maxRunning: 2 }, capacity: { config: { limits: { maxRunning: 7 } } } },
      { set: { "log.level": "warn" }, unset: [] },
      {},
    );

    expect(file).toEqual({
      capacity: { config: { limits: { maxRunning: 7 } } },
      log: { level: "warn" },
    });
    expect(removed).toEqual(["limits.maxRunning"]);
  });
});

describe("saveConfigFile", () => {
  const save = (filesystem: MemoryFilesystem, carried: boolean) =>
    saveConfigFile(filesystem, {
      configPath: "/cfg/config.json",
      original: '{"old":1}',
      file: { new: 1 },
      carried,
      version: "9.9.9",
    });

  it("writes the backup first and the file after, and no backup when nothing was carried", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");

    expect(await save(filesystem, false)).toEqual({});
    expect(await filesystem.exists("/cfg/config.json.before-9.9.9")).toBe(false);
    expect(await save(filesystem, true)).toEqual({
      backup: { path: join("/cfg", "config.json.before-9.9.9"), kept: false },
    });
    expect(await filesystem.readFile("/cfg/config.json.before-9.9.9")).toBe('{"old":1}');
    expect(JSON.parse(await filesystem.readFile("/cfg/config.json"))).toEqual({ new: 1 });
  });

  it("leaves config.json as it was when the backup cannot be written", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    await filesystem.writeFileAtomic("/cfg/config.json", '{"old":1}');
    filesystem.defineFailure("/cfg/config.json.before-9.9.9", "EACCES");

    await expect(save(filesystem, true)).rejects.toThrow();
    expect(await filesystem.readFile("/cfg/config.json")).toBe('{"old":1}');
  });

  it("follows a link, and a target that refuses the write leaves link and target as they were", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    await filesystem.mkdirp("/kept");
    await filesystem.writeFileAtomic("/kept/real.json", '{"old":1}');
    filesystem.defineSymlink("/cfg/config.json", "/kept/real.json");
    filesystem.defineFailure("/kept/real.json", "EACCES");

    await expect(save(filesystem, false)).rejects.toThrow();
    expect((await filesystem.lstat("/cfg/config.json")).kind).toBe("symlink");
  });
});
