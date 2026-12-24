import { describe, expect, it } from "vitest";
import type { ComponentAvailableOutput, SimlockAdminClient } from "../admin/index.js";
import { ERROR_TABLE, SimlockError } from "../contract/errors/index.js";
import { runCli } from "./index.js";
import { fakeClient, outputCapture } from "./test-index.js";

describe("CLI: catalog", () => {
  it("prints a model named after an Object.prototype member with no paired runtime", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getCatalog: () =>
            Promise.resolve({
              platforms: [
                {
                  modelAliases: {},
                  classDefaults: {},
                  modelClasses: {},
                  modelRuntimes: {},
                  models: ["constructor"],
                  platform: "ios",
                  runtimes: [],
                },
              ],
            }),
        }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toContain("    (no class):\n      constructor: (no paired runtime)\n");
  });

  it("prints (none) for a platform with no models", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getCatalog: () =>
            Promise.resolve({
              platforms: [
                {
                  modelAliases: {},
                  classDefaults: {},
                  modelClasses: {},
                  modelRuntimes: {},
                  models: [],
                  platform: "android",
                  runtimes: ["35"],
                },
              ],
            }),
        }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toBe(
      ["Platform: android", "  Runtimes: 35 (default: (none))", "  Models: (none)", ""].join("\n"),
    );
  });

  it("prints the phones-only line right after the platform line, and --json carries virtualDevices false", async () => {
    const entry = {
      classDefaults: {},
      modelAliases: {},
      modelClasses: {},
      modelRuntimes: {},
      models: [],
      platform: "android" as const,
      runtimes: [],
      virtualDevices: false as const,
    };
    const run = async (arguments_: string[]) => {
      const output = outputCapture();
      const environment = output.environmentWith({
        connectAdmin: async () =>
          fakeClient({ getCatalog: () => Promise.resolve({ platforms: [entry] }) }),
      });
      await expect(runCli(arguments_, environment)).resolves.toBe(0);
      return output.stdout;
    };

    expect(await run(["catalog", "--platform", "android"])).toBe(
      [
        "Platform: android",
        "  Virtual devices: off (this worker makes no android virtual devices); only enrolled physical devices are leased",
        "  Runtimes: (none) (default: (none))",
        "  Models: (none)",
        "",
      ].join("\n"),
    );
    expect(JSON.parse(await run(["catalog", "--json"]))).toEqual({ platforms: [entry] });
  });

  it("prints the modes an iOS worker serves after the runtimes line, both when it sends none, and nothing for Android; --json carries what was sent", async () => {
    const entryOf = (platform: "android" | "ios", modes?: ("slim" | "full")[]) => ({
      classDefaults: {},
      modelAliases: {},
      modelClasses: {},
      modelRuntimes: {},
      models: [],
      platform,
      runtimes: [],
      ...(modes === undefined ? {} : { modes }),
    });
    const run = async (arguments_: string[], entry: ReturnType<typeof entryOf>) => {
      const output = outputCapture();
      const environment = output.environmentWith({
        connectAdmin: async () =>
          fakeClient({ getCatalog: () => Promise.resolve({ platforms: [entry] }) }),
      });
      await expect(runCli(arguments_, environment)).resolves.toBe(0);
      return output.stdout;
    };
    const lines = (platform: string, served?: string) => [
      `Platform: ${platform}`,
      "  Runtimes: (none) (default: (none))",
      ...(served === undefined ? [] : [`  Modes served: ${served}`]),
      "  Models: (none)",
      "",
    ];

    expect(await run(["catalog"], entryOf("ios", ["slim"]))).toBe(lines("ios", "slim").join("\n"));
    expect(await run(["catalog"], entryOf("ios", ["full"]))).toBe(lines("ios", "full").join("\n"));
    expect(await run(["catalog"], entryOf("ios"))).toBe(lines("ios", "slim, full").join("\n"));
    expect(await run(["catalog"], entryOf("android"))).toBe(lines("android").join("\n"));
    expect(JSON.parse(await run(["catalog", "--json"], entryOf("ios", ["slim"])))).toEqual({
      platforms: [entryOf("ios", ["slim"])],
    });
    expect(JSON.parse(await run(["catalog", "--json"], entryOf("ios")))).toEqual({
      platforms: [entryOf("ios")],
    });
  });

  it("prints the tags every virtual device of a platform carries, each running Android backend among them, before the models, nothing when there are none, escapes a control character, and --json carries them as sent", async () => {
    const entryOf = (platform: "android" | "ios", virtualTags?: string[]) => ({
      classDefaults: {},
      modelAliases: {},
      modelClasses: {},
      modelRuntimes: {},
      models: [],
      platform,
      runtimes: [],
      ...(virtualTags === undefined ? {} : { virtualTags }),
    });
    const run = async (arguments_: string[], entry: ReturnType<typeof entryOf>) => {
      const output = outputCapture();
      const environment = output.environmentWith({
        connectAdmin: async () =>
          fakeClient({ getCatalog: () => Promise.resolve({ platforms: [entry] }) }),
      });
      await expect(runCli(arguments_, environment)).resolves.toBe(0);
      return output.stdout;
    };
    const redroidWorker = entryOf("android", ["avd", "redroid"]);

    expect({
      android: await run(["catalog", "--platform", "android"], redroidWorker),
      ios: await run(["catalog", "--platform", "ios"], entryOf("ios", ["bank-network"])),
      none: await run(["catalog", "--platform", "android"], entryOf("android")),
      empty: await run(["catalog", "--platform", "android"], entryOf("android", [])),
      escaped: await run(["catalog", "--platform", "android"], entryOf("android", ["a\u001b[31m"])),
    }).toEqual({
      android: [
        "Platform: android",
        "  Runtimes: (none) (default: (none))",
        "  Virtual device tags: avd, redroid",
        "  Models: (none)",
        "",
      ].join("\n"),
      ios: [
        "Platform: ios",
        "  Runtimes: (none) (default: (none))",
        "  Modes served: slim, full",
        "  Virtual device tags: bank-network",
        "  Models: (none)",
        "",
      ].join("\n"),
      none: [
        "Platform: android",
        "  Runtimes: (none) (default: (none))",
        "  Models: (none)",
        "",
      ].join("\n"),
      empty: [
        "Platform: android",
        "  Runtimes: (none) (default: (none))",
        "  Models: (none)",
        "",
      ].join("\n"),
      escaped: [
        "Platform: android",
        "  Runtimes: (none) (default: (none))",
        "  Virtual device tags: a\\u001b[31m",
        "  Models: (none)",
        "",
      ].join("\n"),
    });
    expect(
      JSON.parse(await run(["catalog", "--platform", "android", "--json"], redroidWorker)),
    ).toEqual({ platforms: [{ ...redroidWorker, virtualTags: ["avd", "redroid"] }] });
  });

  it("marks each level only an automated test device image carries, and names the iOS slim categories --except accepts", async () => {
    const run = async (arguments_: string[], entry: Record<string, unknown>) => {
      const output = outputCapture();
      const environment = output.environmentWith({
        connectAdmin: async () =>
          fakeClient({
            getCatalog: () =>
              Promise.resolve({
                platforms: [
                  {
                    classDefaults: {},
                    modelAliases: {},
                    modelClasses: {},
                    models: [],
                    runtimes: [],
                    ...entry,
                  },
                ],
              } as never),
          }),
      });
      await expect(runCli(arguments_, environment)).resolves.toBe(0);
      return output.stdout;
    };
    const android = {
      modelRuntimes: { "Pixel 8": ["34", "35", "36"], "Pixel 9": ["35"] },
      models: ["Pixel 8", "Pixel 9"],
      platform: "android",
      runtimes: ["34", "35", "36"],
    };

    expect({
      withTagOnly: await run(["catalog", "--platform", "android"], {
        ...android,
        tagOnlyRuntimes: { "Pixel 8": ["35"], "Pixel 9": ["35"] },
      }),
      withNone: await run(["catalog", "--platform", "android"], android),
      markedForOneModel: await run(["catalog", "--platform", "android"], {
        ...android,
        tagOnlyRuntimes: { "Pixel 8": ["35"] },
      }),
      markedUnderDefaultTag: await run(["catalog", "--platform", "android"], {
        ...android,
        defaultImageTag: "google_atd",
        images: [{ abi: "x86_64", runtime: "35", tag: "google_atd" }],
        tagOnlyRuntimes: { "Pixel 8": ["35"], "Pixel 9": ["35"] },
      }),
      slim: await run(["catalog", "--platform", "ios"], {
        modelRuntimes: {},
        platform: "ios",
        slimCategories: ["mdm", "store"],
      }),
    }).toEqual({
      withTagOnly: [
        "Platform: android",
        "  Runtimes: 34, 35, 36 (default: (none))",
        "  Models:",
        "    (no class):",
        "      Pixel 8: 34, 35 (needs --image-tag), 36",
        "      Pixel 9: 35 (needs --image-tag)",
        "",
      ].join("\n"),
      withNone: [
        "Platform: android",
        "  Runtimes: 34, 35, 36 (default: (none))",
        "  Models:",
        "    (no class):",
        "      Pixel 8: 34, 35, 36",
        "      Pixel 9: 35",
        "",
      ].join("\n"),
      markedForOneModel: [
        "Platform: android",
        "  Runtimes: 34, 35, 36 (default: (none))",
        "  Models:",
        "    (no class):",
        "      Pixel 8: 34, 35 (needs --image-tag), 36",
        "      Pixel 9: 35",
        "",
      ].join("\n"),
      markedUnderDefaultTag: [
        "Platform: android",
        "  Runtimes: 34, 35, 36 (default: (none))",
        "  Default image tag: google_atd",
        "  Models:",
        "    (no class):",
        "      Pixel 8: 34, 35 (needs --image-tag), 36",
        "      Pixel 9: 35 (needs --image-tag)",
        "  Images (runtime, tag, ABI):",
        "    35 google_atd x86_64",
        "",
      ].join("\n"),
      slim: [
        "Platform: ios",
        "  Runtimes: (none) (default: (none))",
        "  Modes served: slim, full",
        "  Slim categories (--except takes these): mdm, store",
        "  Models: (none)",
        "",
      ].join("\n"),
    });
  });

  it("prints each model with the runtimes it pairs with", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getCatalog: () =>
            Promise.resolve({
              platforms: [
                {
                  defaultRuntime: "26.0",
                  modelAliases: {},
                  classDefaults: {},
                  modelClasses: {},
                  modelRuntimes: {
                    "iPhone 16": ["18.4", "26.0"],
                    "iPhone 8": [],
                    "iPhone XS": ["18.4"],
                  },
                  models: ["iPhone 16", "iPhone XS", "iPhone 8"],
                  platform: "ios",
                  runtimes: ["18.4", "26.0"],
                },
              ],
            }),
        }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toBe(
      [
        "Platform: ios",
        "  Runtimes: 18.4, 26.0 (default: 26.0)",
        "  Modes served: slim, full",
        "  Models:",
        "    (no class):",
        "      iPhone 16: 18.4, 26.0",
        "      iPhone XS: 18.4",
        "      iPhone 8: (no paired runtime)",
        "",
      ].join("\n"),
    );
  });

  it("prints each model under its class in the order of the enum, and an unclassed model under (no class)", async () => {
    const catalog = {
      defaultRuntime: "26.0",
      classDefaults: { phone: "iPhone 17", tablet: "iPad Pro" },
      modelAliases: { "iPhone 17": ["iphone-17", "i17"] },
      modelClasses: {
        "Apple TV 4K": "tv" as const,
        "Apple Watch Series 11 (46mm)": "watch" as const,
        "iPad Pro": "tablet" as const,
        "iPhone 17": "phone" as const,
        "iPhone 16": "phone" as const,
      },
      modelRuntimes: {
        "Apple TV 4K": ["26.0"],
        "Apple Watch Series 11 (46mm)": ["26.0"],
        "iPad Pro": ["26.0"],
        "iPhone 16": ["26.0"],
        "iPhone 17": ["26.0"],
        Mystery: [],
      },
      models: [
        "Mystery",
        "Apple Watch Series 11 (46mm)",
        "iPhone 17",
        "Apple TV 4K",
        "iPad Pro",
        "iPhone 16",
      ],
      platform: "ios" as const,
      runtimes: ["26.0"],
      customModels: ["iPhone 16"],
    };
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({ getCatalog: () => Promise.resolve({ platforms: [catalog] }) }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toBe(
      [
        "Platform: ios",
        "  Runtimes: 26.0 (default: 26.0)",
        "  Modes served: slim, full",
        "  Models:",
        "    phone (default: iPhone 17):",
        "      iPhone 17: 26.0",
        "        Other names: iphone-17, i17",
        "      iPhone 16 (custom): 26.0",
        "    tablet (default: iPad Pro):",
        "      iPad Pro: 26.0",
        "    watch (default: none):",
        "      Apple Watch Series 11 (46mm): 26.0",
        "    tv (default: none):",
        "      Apple TV 4K: 26.0",
        "    (no class):",
        "      Mystery: (no paired runtime)",
        "",
      ].join("\n"),
    );
  });

  it.each([
    {
      field: "classDefaults",
      catalog: {
        classDefaults: { phone: "Pixel 9", tv: "Not Even Listed" },
        modelAliases: {},
        modelClasses: {},
        modelRuntimes: {},
        models: [],
        platform: "android" as const,
        runtimes: [],
      },
    },
    {
      field: "modelClasses",
      catalog: {
        modelAliases: {},
        classDefaults: {},
        modelClasses: { "Pixel 8": "phone" as const, "Odd One": "tv" as const },
        modelRuntimes: {},
        models: ["Pixel 8"],
        platform: "android" as const,
        runtimes: [],
      },
    },
  ])("carries $field in --json as received", async ({ catalog }) => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({ getCatalog: () => Promise.resolve({ platforms: [catalog] }) }),
    });

    await expect(runCli(["catalog", "--json"], environment)).resolves.toBe(0);

    expect(JSON.parse(output.stdout)).toEqual({ platforms: [catalog] });
  });

  it("prints the Android default image tag on the line after Runtimes when set, and carries it in --json only then", async () => {
    const android = {
      classDefaults: {},
      modelAliases: {},
      modelClasses: {},
      modelRuntimes: {},
      models: [],
      platform: "android" as const,
      runtimes: ["36"],
    };
    const run = async (catalog: object, extra: readonly string[]) => {
      const output = outputCapture();
      const environment = output.environmentWith({
        connectAdmin: async () =>
          fakeClient({
            getCatalog: () => Promise.resolve({ platforms: [catalog as typeof android] }),
          }),
      });
      await expect(
        runCli(["catalog", "--platform", "android", ...extra], environment),
      ).resolves.toBe(0);
      return output.stdout;
    };
    const tagged = { ...android, defaultImageTag: "google_apis_playstore" };

    expect(await run(tagged, [])).toBe(
      [
        "Platform: android",
        "  Runtimes: 36 (default: (none))",
        "  Default image tag: google_apis_playstore",
        "  Models: (none)",
        "",
      ].join("\n"),
    );
    expect(await run(android, [])).not.toContain("Default image tag");
    expect(JSON.parse(await run(tagged, ["--json"])).platforms[0].defaultImageTag).toBe(
      "google_apis_playstore",
    );
    expect(JSON.parse(await run(android, ["--json"])).platforms[0]).not.toHaveProperty(
      "defaultImageTag",
    );
  });

  it("prints (none) for a platform that has images but none installed", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getCatalog: () =>
            Promise.resolve({
              platforms: [
                {
                  images: [],
                  modelAliases: {},
                  classDefaults: {},
                  modelClasses: {},
                  modelRuntimes: {},
                  models: [],
                  platform: "android",
                  runtimes: [],
                },
              ],
            }),
        }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toBe(
      [
        "Platform: android",
        "  Runtimes: (none) (default: (none))",
        "  Models: (none)",
        "  Images: (none)",
        "",
      ].join("\n"),
    );
  });

  it("prints a model's other names and each image", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getCatalog: () =>
            Promise.resolve({
              platforms: [
                {
                  defaultRuntime: "35",
                  images: [
                    { abi: "x86_64", runtime: "34", tag: "default" },
                    { abi: "arm64-v8a", runtime: "35", tag: "google_apis" },
                  ],
                  modelAliases: { "Pixel 8": ["pixel_8"] },
                  classDefaults: {},
                  modelClasses: { "Pixel 8": "phone" },
                  modelRuntimes: { "My Tablet": ["34", "35"], "Pixel 8": ["34", "35"] },
                  models: ["My Tablet", "Pixel 8"],
                  platform: "android",
                  runtimes: ["34", "35"],
                },
              ],
            }),
        }),
    });

    await expect(runCli(["catalog"], environment)).resolves.toBe(0);

    expect(output.stdout).toBe(
      [
        "Platform: android",
        "  Runtimes: 34, 35 (default: 35)",
        "  Models:",
        "    phone (default: none):",
        "      Pixel 8: 34, 35",
        "        Other names: pixel_8",
        "    (no class):",
        "      My Tablet: 34, 35",
        "  Images (runtime, tag, ABI):",
        "    34 default x86_64",
        "    35 google_apis arm64-v8a",
        "",
      ].join("\n"),
    );
  });

  it("exits 12 when the daemon refuses with DOWNLOADS_DISABLED", async () => {
    const output = outputCapture();
    const client = fakeClient({
      installComponent: () =>
        Promise.reject(
          new SimlockError("DOWNLOADS_DISABLED", "domain", "downloads.policy is never", {
            policy: "never",
          }),
        ),
    });

    await expect(
      runCli(
        ["component", "install", "ios", "26.4"],
        output.environmentWith({ connectAdmin: async () => client }),
      ),
    ).resolves.toBe(12);
    expect(output.stdout).toBe("");
    expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toEqual({
      error: { code: "DOWNLOADS_DISABLED", message: expect.any(String) },
    });
  });

  it.each([
    ["a missing version", ["component", "install", "ios"]],
    ["an extra argument", ["component", "install", "ios", "26.4", "26.5"]],
    ["an unknown platform", ["component", "install", "tvos", "26.4"]],
    ["--json", ["component", "install", "ios", "26.4", "--json"]],
    ["an unknown subcommand", ["component", "uninstall", "ios", "26.4"]],
  ])("exits 2 with USAGE for %s, without asking the daemon", async (_label, argv) => {
    const output = outputCapture();
    let installs = 0;
    const client = fakeClient({
      installComponent: (input) => {
        installs += 1;
        return Promise.resolve({ ...input, component: input.version, outcome: "installed" });
      },
    });

    await expect(
      runCli(argv, output.environmentWith({ connectAdmin: async () => client })),
    ).resolves.toBe(2);
    expect(installs).toBe(0);
    expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toMatchObject({
      error: { code: "USAGE" },
    });
  });

  it.each([[["component"]], [["component", "--help"]], [["component", "install", "--help"]]])(
    "prints the command's usage for %j without connecting to the daemon",
    async (argv) => {
      const output = outputCapture();
      let connected = false;

      await expect(
        runCli(
          argv,
          output.environmentWith({
            connectAdmin: async () => {
              connected = true;
              return fakeClient();
            },
          }),
        ),
      ).resolves.toBe(0);
      expect(output.stdout).toBe(
        "Usage: simlock component install <ios|android> <version> [--worker <id>... | --all-workers]\n" +
          "       simlock component list [--platform <ios|android>]\n" +
          "       simlock component list --available [--platform <ios|android>] [--json]\n" +
          "       simlock component remove <ios|android> <version> [--dry-run] [--yes]\n",
      );
      expect(connected).toBe(false);
    },
  );
});

describe("CLI: component install on a gateway's workers (ADR 0010 §7)", () => {
  function progressLines(stderr: string): unknown[] {
    return stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown)
      .filter((line) => !Object.hasOwn(line as object, "notice"));
  }

  it("--all-workers prints progress with each worker's id, one result line, and exits 15 when one worker is refused", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const results = [
      { outcome: "installed" as const, version: "35", workerId: "wrk_a" },
      {
        error: { code: "DOWNLOADS_DISABLED", message: "Downloads are disabled" },
        outcome: "refused" as const,
        workerId: "wrk_b",
      },
    ];
    const client = fakeClient({
      installComponentOnWorkers: async (input, options) => {
        asked.push(input);
        options?.onProgress?.({ stage: "waiting", workerId: "wrk_a" });
        options?.onProgress?.({ fraction: 0.5, stage: "downloading", workerId: "wrk_b" });
        return { results };
      },
    });

    await expect(
      runCli(
        ["component", "install", "android", "35", "--all-workers"],
        output.environmentWith({ connectAdmin: async () => client }),
      ),
    ).resolves.toBe(15);

    expect(asked).toEqual([{ platform: "android", version: "35", workers: "all" }]);
    expect(progressLines(output.stderr)).toEqual([
      { stage: "waiting", workerId: "wrk_a" },
      { fraction: 0.5, stage: "downloading", workerId: "wrk_b" },
    ]);
    expect(output.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(output.stdout)).toEqual({ results });
  });

  it("exits 0 when every named worker ends installed or already-installed, and names each --worker given", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const client = fakeClient({
      installComponentOnWorkers: async (input) => {
        asked.push(input);
        return {
          results: [
            { outcome: "installed", version: "26.4", workerId: "wrk_a" },
            { outcome: "already-installed", version: "26.4", workerId: "wrk_b" },
          ],
        };
      },
    });

    await expect(
      runCli(
        ["component", "install", "ios", "26.4", "--worker", "wrk_a", "--worker", "wrk_b"],
        output.environmentWith({ connectAdmin: async () => client }),
      ),
    ).resolves.toBe(0);

    expect(asked).toEqual([{ platform: "ios", version: "26.4", workers: ["wrk_a", "wrk_b"] }]);
  });

  it.each(["skipped", "failed", "unknown"] as const)(
    "exits 15 when a worker ends %s",
    async (outcome) => {
      const output = outputCapture();
      const client = fakeClient({
        installComponentOnWorkers: async () => ({
          results: [
            { outcome: "installed", version: "35", workerId: "wrk_a" },
            { error: { code: "WORKER_UNREACHABLE", message: "gone" }, outcome, workerId: "wrk_b" },
          ],
        }),
      });

      await expect(
        runCli(
          ["component", "install", "android", "35", "--all-workers"],
          output.environmentWith({ connectAdmin: async () => client }),
        ),
      ).resolves.toBe(15);
    },
  );

  it("refuses --worker together with --all-workers as USAGE, without connecting", async () => {
    const output = outputCapture();
    let connected = false;

    await expect(
      runCli(
        ["component", "install", "android", "35", "--worker", "wrk_a", "--all-workers"],
        output.environmentWith({
          connectAdmin: async () => {
            connected = true;
            return fakeClient();
          },
        }),
      ),
    ).resolves.toBe(2);
    expect(connected).toBe(false);
    expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toMatchObject({
      error: { code: "USAGE" },
    });
  });

  it.each([
    "component install <ios|android> <version>",
    "events, stats,",
    "component list [--platform <ios|android>]",
  ])("lists the command in the usage banner: %s", async (fragment) => {
    const output = outputCapture();
    await runCli(["--help"], output.environmentWith({}));
    expect(output.stdout).toContain(fragment);
  });
});

describe("CLI: component list (ADR 0010 §8)", () => {
  const listing = {
    components: [
      {
        devices: 2,
        foreignDevices: 1,
        installedAt: 1_790_864_071_200,
        installedBySimlock: true,
        platform: "android" as const,
        sizeBytes: 4_200_000_000,
        variant: "google_apis/arm64-v8a",
        version: "35",
      },
    ],
  };

  it("prints the daemon's component.list answer as one JSON object on stdout, and exits 0", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const client = fakeClient({
      listComponents: async (input) => {
        asked.push(input);
        return listing;
      },
    });

    await expect(
      runCli(["component", "list"], output.environmentWith({ connectAdmin: async () => client })),
    ).resolves.toBe(0);

    expect(asked).toEqual([{}]);
    expect(output.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(output.stdout)).toEqual(listing);
  });

  it("asks for one platform with --platform", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const client = fakeClient({
      listComponents: async (input) => {
        asked.push(input);
        return { components: [] };
      },
    });

    await expect(
      runCli(
        ["component", "list", "--platform", "ios"],
        output.environmentWith({ connectAdmin: async () => client }),
      ),
    ).resolves.toBe(0);

    expect(asked).toEqual([{ platform: "ios" }]);
  });

  it.each([
    ["an unknown platform", ["component", "list", "--platform", "tvos"]],
    ["a positional argument", ["component", "list", "ios"]],
    ["an unknown flag", ["component", "list", "--json"]],
  ])("exits 2 with USAGE for %s, without asking the daemon", async (_label, argv) => {
    const output = outputCapture();
    let listed = 0;
    const client = fakeClient({
      listComponents: () => {
        listed += 1;
        return Promise.resolve({ components: [] });
      },
    });

    await expect(
      runCli(argv, output.environmentWith({ connectAdmin: async () => client })),
    ).resolves.toBe(2);
    expect(listed).toBe(0);
    expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toMatchObject({
      error: { code: "USAGE" },
    });
  });
});

describe("CLI: component list --available", () => {
  const gibibyte = 1024 ** 3;
  const answer: ComponentAvailableOutput = {
    platforms: [
      {
        disk: { freeBytes: 30.19 * gibibyte, id: "disk-1", keepFreeBytes: 10 * gibibyte },
        notices: ["Older versions come from \u009b31mApple"],
        platform: "ios",
        versions: [
          row("27.0", 7.71, { estimated: true }),
          row("26.5", 9, { installed: true }),
          row("18.5", 21, { fits: false }),
        ],
      },
      {
        notices: [],
        platform: "android",
        unavailable: { code: "tools-missing", reason: "No SDK\u001b[2J\nfound." },
        versions: [],
      },
    ],
  };

  function row(
    version: string,
    gibibytes: number,
    state: Partial<ComponentAvailableOutput["platforms"][number]["versions"][number]>,
  ) {
    return {
      estimated: false,
      fits: true,
      installBytes: Math.round(gibibytes * gibibyte),
      installed: false,
      version,
      ...state,
    };
  }

  async function run(
    flags: readonly string[],
    listAvailableComponents: SimlockAdminClient["listAvailableComponents"],
  ) {
    const output = outputCapture();
    const code = await runCli(
      ["component", "list", "--available", ...flags],
      output.environmentWith({ connectAdmin: async () => fakeClient({ listAvailableComponents }) }),
    );
    return { code, output };
  }

  it("prints each platform's versions with a size rounded up, their state, the room rounded down, the notices and the reason, with no control character of theirs", async () => {
    const { code, output } = await run([], async () => answer);

    expect(code).toBe(0);
    expect(output.stdout).toBe(`iOS
  27.0  about 7.8 GiB
  26.5        9.0 GiB  installed
  18.5       21.0 GiB  does not fit
  Free disk space: 30.1 GiB. An install must leave 10.0 GiB free.
  Older versions come from \\u009b31mApple

Android
  No emulator image can be installed: No SDK\\u001b[2J\\u000afound.

Install one by its version: simlock component install ios 27.0
`);
  });

  it("prints the same answer as one JSON line with --json, control characters escaped, and asks for the platform named", async () => {
    const asked: unknown[] = [];
    const { code, output } = await run(["--json", "--platform", "ios"], async (input) => {
      asked.push(input);
      return answer;
    });

    expect(code).toBe(0);
    expect(asked).toEqual([{ platform: "ios" }]);
    expect(output.stdout.endsWith("\n")).toBe(true);
    expect(output.stdout.trimEnd()).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(output.stdout)).toEqual(answer);
  });

  it("keeps --local in its example", async () => {
    const { output } = await run(["--local"], async () => answer);

    expect(output.stdout).toContain(": simlock --local component install ios 27.0\n");
  });

  it("says what an install by name is counted as, beside the free space, when a platform's list cannot be read", async () => {
    const { output } = await run([], async () => ({
      platforms: [
        {
          disk: { freeBytes: 30 * gibibyte, id: "disk-1", keepFreeBytes: 10 * gibibyte },
          notices: [],
          platform: "android",
          unavailable: {
            code: "list-unreadable",
            installBytes: 11 * gibibyte,
            reason: "No answer.",
          },
          versions: [],
        },
      ],
    }));

    expect(output.stdout).toBe(`Android
  No emulator image is listed: No answer.
  An install by name is counted as about 11.0 GiB.
  Free disk space: 30.0 GiB. An install must leave 10.0 GiB free.
`);
  });

  it.each([
    ["android", "tools-missing", "No emulator image can be installed"],
    ["android", "license-not-accepted", "No emulator image can be installed"],
    ["android", "list-unreadable", "No emulator image is listed"],
    ["android", "nothing-listed", "No emulator image is listed"],
    ["android", "failed", "No emulator image is listed"],
    ["android", "downloads-disabled", "Nothing to install"],
    ["ios", "tools-missing", "Nothing to install"],
    ["ios", "nothing-listed", "Nothing to install"],
  ] as const)(
    "speaks of emulator images alone where another kind of Android image may still install, and never on iOS: %s %s",
    async (platform, code, lead) => {
      const { output } = await run([], async () => ({
        platforms: [{ notices: [], platform, unavailable: { code, reason: "Why." }, versions: [] }],
      }));

      expect(output.stdout.split("\n")[1]).toBe(`  ${lead}: Why.`);
    },
  );

  const RESTART =
    "When nobody uses it, run simlock daemon stop, then simlock daemon start, and run this command again";
  const mismatch = (daemon: number) =>
    new SimlockError("PROTOCOL_VERSION_UNSUPPORTED", "protocol", "no overlap", {
      client: { max: 134, min: 134 },
      daemon: { max: daemon, min: daemon },
      daemonVersion: "0.0.0",
    });

  it.each([
    [
      "an older worker",
      mismatch(133),
      `The worker that runs is an older release of Simlock. ${RESTART}`,
    ],
    [
      "a worker that does not know the request",
      new SimlockError("UNKNOWN_REQUEST", "protocol", "Unknown request type", {}),
      `The worker that runs is an older release of Simlock. ${RESTART}`,
    ],
    [
      "a newer worker",
      mismatch(135),
      "The worker that runs is a newer release than this copy of Simlock. Update this copy with npm i -g simlock, and run this command again",
    ],
    [
      "a worker that does not say its release",
      // why: a worker of another release sends what it likes, so its answer may lack the details.
      new SimlockError(
        "PROTOCOL_VERSION_UNSUPPORTED",
        "protocol",
        "no overlap",
        undefined as never,
      ),
      `The worker that runs is another release of Simlock, and does not say which. Update this copy with npm i -g simlock first. ${RESTART}`,
    ],
  ] as const)("says which side to update for %s", async (_name, error, message) => {
    const { code, output } = await run([], () => Promise.reject(error));

    expect(code).toBe(ERROR_TABLE[error.code].cliExitCode);
    expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toEqual({
      error: { code: error.code, message },
    });
    expect(output.stdout).toBe("");
  });
});
