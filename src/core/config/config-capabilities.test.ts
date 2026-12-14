import { describe, expect, it, vi } from "vitest";

import { configSchema } from "../../contract/index.js";
import { FakeSystemStats } from "../../ports/stats/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { loadConfig, type Config, type ModuleConfigEntry } from "./index.js";
import { objectValidator, stringValue } from "../../shared/validation/index.js";

const configPath = "/home/agent/.simlock/config.json";

function entry(overrides: Partial<ModuleConfigEntry> = {}): ModuleConfigEntry {
  return {
    defaults: { greeting: "hello" },
    gatewayKeys: [],
    name: "alpha",
    validator: objectValidator({ greeting: stringValue }),
    ...overrides,
  };
}

async function load(
  contents: unknown,
  modules: readonly ModuleConfigEntry[] = [entry()],
  warnings: string[] = [],
  role: "worker" | "gateway" = "worker",
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(configPath, JSON.stringify(contents));
  const config = await loadConfig({
    configPath,
    filesystem,
    modules,
    role,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
    warn: (message) => warnings.push(message),
  });
  return config as Config & {
    readonly capabilities: Readonly<Record<string, Record<string, unknown>>>;
  };
}

describe("loadConfig with optional modules", () => {
  it("fills a module's section from its defaults, with enabled false, when the file has none", async () => {
    const config = await load({});

    expect(config.capabilities).toEqual({ alpha: { enabled: false, greeting: "hello" } });
  });

  it('warns Unknown config key: "capabilities.nope" for a name no module has, and drops it', async () => {
    const warnings: string[] = [];

    const config = await load(
      { capabilities: { alpha: { enabled: true }, nope: {} } },
      [entry()],
      warnings,
    );

    expect(warnings).toEqual(['Unknown config key: "capabilities.nope"']);
    expect(Object.keys(config.capabilities)).toEqual(["alpha"]);
  });

  it("validates a module's section with its validator, and warns about an unknown key inside it but not about enabled", async () => {
    const warnings: string[] = [];

    const config = await load(
      { capabilities: { alpha: { enabled: true, extra: 1, greeting: "hi" } } },
      [entry()],
      warnings,
    );

    expect(warnings).toEqual(['Unknown config key: "capabilities.alpha.extra"']);
    expect(config.capabilities["alpha"]).toEqual({ enabled: true, greeting: "hi" });
    await expect(load({ capabilities: { alpha: { greeting: 3 } } })).rejects.toThrow(
      "capabilities.alpha.greeting",
    );
  });

  it("refuses a non-boolean capabilities.<name>.enabled", async () => {
    await expect(load({ capabilities: { alpha: { enabled: true } } })).resolves.toBeDefined();

    await expect(load({ capabilities: { alpha: { enabled: "yes" } } })).rejects.toThrow(
      "capabilities.alpha.enabled",
    );
  });

  it("runs a module's check against the merged config, and fails the load when it throws", async () => {
    const seen = vi.fn();
    const check = (section: { greeting: string }, config: Config) => {
      seen(config.mode);
      if (section.greeting === "bad") throw new Error("greeting is bad");
    };
    const checked = entry({ check: check as NonNullable<ModuleConfigEntry["check"]> });
    await load({ capabilities: { alpha: { greeting: "good" } } }, [checked]);

    await expect(load({ capabilities: { alpha: { greeting: "bad" } } }, [checked])).rejects.toThrow(
      "greeting is bad",
    );

    expect(seen).toHaveBeenCalledWith("worker");
  });

  it("on a gateway, reads enabled without a warning, and warns about a key outside gatewayKeys, naming capabilities.<name>.<key>", async () => {
    const contents = {
      capabilities: { alpha: { enabled: true, greeting: "hi" } },
    };
    const closed: string[] = [];
    const open: string[] = [];

    const config = await load(contents, [entry()], closed, "gateway");
    await load(contents, [entry({ gatewayKeys: ["greeting"] })], open, "gateway");

    expect(config.capabilities["alpha"]?.["enabled"]).toBe(true);
    expect(closed).toEqual([
      'Ignoring "capabilities.alpha.greeting": it configures a worker, and this daemon runs in gateway mode.',
    ]);
    expect(open).toEqual([]);
  });

  it("config.get's schema keeps capabilities with each module's section", async () => {
    const config = await load({ capabilities: { alpha: { enabled: true } } });

    const parsed = configSchema.parse(config) as unknown as { capabilities?: unknown };

    expect(parsed.capabilities).toEqual({ alpha: { enabled: true, greeting: "hello" } });
  });
});

describe("loadConfig with worker tags", () => {
  const badName =
    'Invalid config value for "tags[0]": expected a name of 1 to 32 lowercase letters, digits and hyphens that starts with a letter';
  const refusals: readonly (readonly [string, unknown, string])[] = [
    ["an uppercase name", ["Bank"], badName],
    ["a name that starts with a digit", ["1st-floor"], badName],
    ["a name of 33 characters", ["a".repeat(33)], badName],
    ["a name that is not a string", [null], badName],
    [
      "nine names",
      Array.from({ length: 9 }, (_, index) => `tag-${String.fromCharCode(97 + index)}`),
      'Invalid config value for "tags": expected at most 8 names',
    ],
    [
      "a name listed twice",
      ["a", "a"],
      'Invalid config value for "tags": expected each name once, "a" is listed twice',
    ],
    [
      "the name of a module",
      ["alpha"],
      'Invalid config value for "tags": expected no module name, "alpha" names an optional module',
    ],
    ["a string", "bank-network", 'Invalid config value for "tags": expected a list of tag names'],
  ];

  it("refuses tags that break a name rule with the message naming the rule, and accepts a valid list", async () => {
    const accepted = await load({ tags: ["bank-network", "a".repeat(32)] });
    expect(accepted.tags).toEqual(["bank-network", "a".repeat(32)]);

    for (const [, tags, message] of refusals) {
      await expect(load({ tags })).rejects.toThrow(message);
    }
  });

  it("on a gateway, warns that tags configure a worker and starts, and says nothing when tags are absent", async () => {
    const set: string[] = [];
    const absent: string[] = [];

    await load({ tags: ["bank-network"] }, [entry()], set, "gateway");
    await load({}, [entry()], absent, "gateway");

    expect(set).toEqual([
      'Ignoring "tags": it configures a worker, and this daemon runs in gateway mode.',
    ]);
    expect(absent).toEqual([]);
  });
});

describe("loadConfig with virtual tags", () => {
  const name = "a name of 1 to 32 lowercase letters, digits and hyphens that starts with a letter";

  it.each(["android", "ios"] as const)(
    "%s.virtualTags keeps a valid list in order, defaults to none, refuses a list that breaks a name rule with the message naming the rule, and on a gateway warns and is ignored",
    async (platform) => {
      const key = `${platform}.virtualTags`;
      const write = (virtualTags: unknown) => ({ [platform]: { virtualTags } });
      const eight = Array.from(
        { length: 8 },
        (_, index) => `tag-${String.fromCharCode(97 + index)}`,
      );
      const accepted: readonly (readonly [unknown, readonly string[]])[] = [
        [[], []],
        [["bank-network"], ["bank-network"]],
        [
          ["eu-west", "bank-network"],
          ["eu-west", "bank-network"],
        ],
        [["a".repeat(32)], ["a".repeat(32)]],
        [eight, eight],
      ];
      const refused: readonly (readonly [unknown, string])[] = [
        [["Bank"], `"${key}[0]": expected ${name}`],
        [["1st-floor"], `"${key}[0]": expected ${name}`],
        [["a".repeat(33)], `"${key}[0]": expected ${name}`],
        [
          Array.from({ length: 9 }, (_, index) => `tag-${String.fromCharCode(97 + index)}`),
          `"${key}": expected at most 8 names`,
        ],
        [["a", "a"], `"${key}": expected each name once, "a" is listed twice`],
        [["alpha"], `"${key}": expected no module name, "alpha" names an optional module`],
        ["bank-network", `"${key}": expected a list of tag names`],
      ];

      expect((await load({}))[platform].virtualTags).toEqual([]);
      for (const [written, kept] of accepted) {
        expect((await load(write(written)))[platform].virtualTags, JSON.stringify(written)).toEqual(
          kept,
        );
      }
      for (const [written, message] of refused) {
        await expect(load(write(written)), JSON.stringify(written)).rejects.toThrow(message);
      }
      const warnings: string[] = [];
      await load(write(["bank-network"]), [entry()], warnings, "gateway");
      expect(warnings).toEqual([
        `Ignoring "${platform}": it configures a worker, and this daemon runs in gateway mode.`,
      ]);
    },
  );
});
