import { describe, expect, it } from "vitest";
import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { type Config } from "./config/index.js";
import { Doctor, type DoctorFinding } from "./doctor.js";
import { RuntimeMissingError } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { SerializedDecision } from "./domain/index.js";
import { config, loadRegistry } from "./test-doctor.js";

// why: pure logic with many cases: Doctor's drift, stall and finding classification, built
// directly over a fake driver and a test registry rather than a whole daemon.
describe("Doctor: warm pool targets", () => {
  const entry = (maxRunning: number) => ({
    maxRunning,
    overLimit: false,
    reserved: 0,
    running: 0,
  });
  const limits = (limit: { ios?: number; android?: number; global?: number }) => ({
    android: entry(limit.android ?? 10),
    global: entry(limit.global ?? 20),
    ios: entry(limit.ios ?? 10),
  });
  const figuresOf = (
    targets: readonly {
      model: string;
      origin?: "configured" | "learned";
      osVersion?: string;
      platform?: "ios" | "android";
      short?: "runtime-missing" | "unknown-model" | "ram-budget";
      unmeetable?: string;
    }[],
  ) => ({
    enabled: true,
    reserveRunning: { android: 0, ios: 0 },
    targets: targets.map((target) => ({
      booting: 0,
      count: 1,
      mode: "full" as const,
      origin: "configured" as const,
      platform: "ios" as const,
      ready: 0,
      ...target,
    })),
  });

  async function findings(options: {
    readonly targets?: Config["warmPool"]["targets"];
    readonly reserve?: { ios: number; android: number };
    readonly enabled?: boolean;
    readonly limit?: { ios?: number; android?: number; global?: number };
    readonly figures?: ReturnType<typeof figuresOf>;
    readonly driver?: Omit<ConstructorParameters<typeof FakeDriver>[0], "clock" | "platform"> & {
      readonly platform?: "ios" | "android";
    };
    readonly virtualDevices?: Partial<Record<"ios" | "android", boolean>>;
    readonly platforms?: readonly ("ios" | "android")[];
    readonly downloads?: Pick<Config["downloads"], "policy">;
    readonly refusals?: Partial<Record<"ios" | "android", RuntimeMissingError>>;
  }): Promise<DoctorFinding[]> {
    const clock = new FakeClock(10_000);
    const eventBus = new EventBus(clock);
    const registry = await loadRegistry(clock, eventBus);
    // why: the downloads policy decides which remedy a runtime-missing target gets (#2594).
    const base = {
      ...config(),
      downloads: { policy: "on-request" as const, ...options.downloads },
    };
    const doctor = new Doctor({
      decisions: new SerializedDecision(),
      clock,
      config: {
        ...base,
        android: { virtualDevices: options.virtualDevices?.android ?? true },
        ios: { ...base.ios, virtualDevices: options.virtualDevices?.ios ?? true },
        warmPool: {
          ...base.warmPool,
          enabled: options.enabled ?? true,
          reserveRunning: options.reserve ?? { android: 0, ios: 0 },
          targets: options.targets ?? [],
        },
      },
      drivers: (options.platforms ?? ["ios", "android"]).map((platform) => {
        const driver = new FakeDriver({ clock, platform, ...options.driver });
        const refusal = options.refusals?.[platform];
        if (refusal !== undefined) driver.failOn("resolveSpec", 1, refusal);
        return driver;
      }),
      eventBus,
      registry,
      warmPool: {
        figures: () => options.figures ?? figuresOf([]),
        runningCapacity: () => limits(options.limit ?? {}),
      },
    });
    const report = await doctor.reconcile();
    return report.findings.filter((finding) => finding.kind === "warm-pool-target-unreachable");
  }

  it("reports a configured target short with runtime-missing as unreachable, naming the install command, and no learned entry, even one short runtime-missing", async () => {
    const found = await findings({
      figures: figuresOf([
        { model: "iPhone 17", osVersion: "26.0" },
        { model: "iPhone 17", osVersion: "27.0", short: "runtime-missing" },
        { model: "iPhone 16", origin: "learned", osVersion: "27.0", short: "runtime-missing" },
        { model: "iPhone 15", origin: "learned", osVersion: "26.0", short: "unknown-model" },
      ]),
    });

    expect(found).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message: "iOS 27.0 is not installed",
        platform: "ios",
        reason: "runtime-missing",
        remedy: "run simlock component install ios 27.0",
        target: "iPhone 17 / 27.0 / full",
      },
    ]);
  });

  it.each([
    ["ios", "iOS", "iPhone 17", ["18.0", "26.0"], "26.0"],
    ["android", "Android", "Television (1080p)", ["34", "35"], "35"],
  ] as const)(
    "names simlock catalog, not component install, for an installed %s version the target's model does not pair with",
    async (platform, name, model, runtimes, unpaired) => {
      const found = await findings({
        driver: {
          availableOsVersions: [...runtimes],
          knownModels: [model],
          modelRuntimes: { [model]: runtimes.filter((runtime) => runtime !== unpaired) },
          platform,
        },
        figures: figuresOf([{ model, osVersion: unpaired, platform, short: "runtime-missing" }]),
      });

      expect(found).toStrictEqual([
        {
          kind: "warm-pool-target-unreachable",
          message: `${model} does not pair with ${name} ${unpaired}`,
          platform,
          reason: "runtime-missing",
          remedy: `run simlock catalog --platform ${platform}`,
          target: `${model} / ${unpaired} / full`,
        },
      ]);
    },
  );

  it("keeps the install text for a version the platform's catalog does not list", async () => {
    const found = await findings({
      driver: {
        availableOsVersions: ["26.0"],
        knownModels: ["iPhone 17"],
        platform: "ios",
      },
      figures: figuresOf([{ model: "iPhone 17", osVersion: "27.0", short: "runtime-missing" }]),
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        message: "iOS 27.0 is not installed",
        remedy: "run simlock component install ios 27.0",
      }),
    ]);
  });

  it.each([
    {
      message: "iOS 15.5 is not installed, and iOS 16.0 is the oldest runtime Simlock can install",
      osVersion: "15.5",
      platform: "ios",
      remedy: "install iOS 15.5 from Xcode, or remove the target from warmPool.targets",
    },
    {
      message: "iOS 15 is not installed, and iOS 16.0 is the oldest runtime Simlock can install",
      osVersion: "15",
      platform: "ios",
      remedy: "install iOS 15 from Xcode, or remove the target from warmPool.targets",
    },
    {
      message: "iOS 16.0 is not installed",
      osVersion: "16.0",
      platform: "ios",
      remedy: "run simlock component install ios 16.0",
    },
    {
      message: "Android 15 is not installed",
      osVersion: "15",
      platform: "android",
      remedy: "run simlock component install android 15",
    },
  ] as const)(
    "names Xcode, not component install, for a missing $platform $osVersion target below the iOS download floor of 16.0",
    async ({ message, osVersion, platform, remedy }) => {
      const model = platform === "ios" ? "iPhone 13" : "Pixel 9";
      const found = await findings({
        figures: figuresOf([{ model, osVersion, platform, short: "runtime-missing" }]),
      });

      expect(found).toStrictEqual([
        {
          kind: "warm-pool-target-unreachable",
          message,
          platform,
          reason: "runtime-missing",
          remedy,
          target: `${model} / ${osVersion} / full`,
        },
      ]);
    },
  );

  it.each([
    {
      message:
        "no installed iOS runtime satisfies <16, and iOS 16.0 is the oldest runtime Simlock can install",
      osVersion: "<16",
      platform: "ios",
      remedy:
        "install an iOS runtime inside <16 from Xcode, or remove the target from warmPool.targets",
    },
    {
      message:
        "no installed iOS runtime satisfies >=15.0 <15.6, and iOS 16.0 is the oldest runtime Simlock can install",
      osVersion: ">=15.0 <15.6",
      platform: "ios",
      remedy:
        "install an iOS runtime inside >=15.0 <15.6 from Xcode, or remove the target from warmPool.targets",
    },
    {
      message: "no installed iOS runtime satisfies <16.1",
      osVersion: "<16.1",
      platform: "ios",
      remedy:
        "run simlock component list --platform ios to see the versions, then simlock component install ios <version> for one inside <16.1",
    },
    {
      message: "no installed Android runtime satisfies <16",
      osVersion: "<16",
      platform: "android",
      remedy:
        "run simlock component list --platform android to see the versions, then simlock component install android <version> for one inside <16",
    },
  ] as const)(
    "names Xcode, not component install, for a missing $platform range target $osVersion that admits no version from the iOS download floor of 16.0",
    async ({ message, osVersion, platform, remedy }) => {
      const model = platform === "ios" ? "iPhone 13" : "Pixel 9";
      const found = await findings({
        figures: figuresOf([{ model, osVersion, platform, short: "runtime-missing" }]),
      });

      expect(found).toStrictEqual([
        {
          kind: "warm-pool-target-unreachable",
          message,
          platform,
          reason: "runtime-missing",
          remedy,
          target: `${model} / ${osVersion} / full`,
        },
      ]);
    },
  );

  it("names <platform>.virtualDevices for a configured target on a phones-only platform, and keeps today's findings with the key true or on the other platform", async () => {
    const androidTarget = { model: "Pixel 9", osVersion: "36", platform: "android" } as const;
    const target = "Pixel 9 / 36 / full";

    const off = await findings({
      figures: figuresOf([{ ...androidTarget, short: "unknown-model" }]),
      virtualDevices: { android: false },
    });
    const on = await findings({
      figures: figuresOf([{ ...androidTarget, short: "unknown-model" }]),
    });
    const otherOff = await findings({
      figures: figuresOf([{ model: "iPhone 99", osVersion: "26.0", short: "unknown-model" }]),
      virtualDevices: { android: false },
    });

    expect(off).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message: `${target} cannot be met: android.virtualDevices is false`,
        platform: "android",
        reason: "unknown-model",
        remedy: "remove the target from warmPool.targets, or set android.virtualDevices true",
        target,
      },
    ]);
    expect(on).toStrictEqual([
      expect.objectContaining({
        message: "Pixel 9 is not a known Android model",
        reason: "unknown-model",
      }),
    ]);
    expect(otherOff).toStrictEqual([
      expect.objectContaining({
        message: "iPhone 99 is not a known iOS model",
        platform: "ios",
      }),
    ]);
  });

  it("leaves a phones-only platform's reserveRunning out of the room the targets are checked against", async () => {
    const ask = (virtualDevices: boolean) =>
      findings({
        limit: { global: 2 },
        reserve: { android: 2, ios: 0 },
        targets: [{ count: 2, model: "iPhone 17", platform: "ios" }],
        virtualDevices: { android: virtualDevices },
      });

    expect(await ask(true)).toStrictEqual([
      expect.objectContaining({ reason: "over-limit", target: "all targets" }),
    ]);
    expect(await ask(false)).toStrictEqual([]);
  });

  it("leaves the reserveRunning of a platform with no driver on this host out of the room the targets are checked against", async () => {
    const ask = (platforms: readonly ("ios" | "android")[]) =>
      findings({
        limit: { global: 2 },
        platforms,
        reserve: { android: 2, ios: 0 },
        targets: [{ count: 2, model: "iPhone 17", platform: "ios" }],
      });

    expect(await ask(["ios", "android"])).toStrictEqual([
      expect.objectContaining({ reason: "over-limit", target: "all targets" }),
    ]);
    expect(await ask(["ios"])).toStrictEqual([]);
  });

  it("reports a target short with unknown-model as unreachable", async () => {
    const found = await findings({
      figures: figuresOf([{ model: "iPhone 99", osVersion: "26.0", short: "unknown-model" }]),
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        kind: "warm-pool-target-unreachable",
        platform: "ios",
        reason: "unknown-model",
        target: "iPhone 99 / 26.0 / full",
      }),
    ]);
  });

  it("reports one finding for two iOS targets of 2 on a running limit of 3, naming the sum and the limit", async () => {
    const found = await findings({
      limit: { ios: 3 },
      targets: [
        { count: 2, model: "iPhone 17", platform: "ios" },
        { count: 2, model: "iPhone 16", platform: "ios" },
      ],
    });

    expect(found).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message:
          "the ios targets want 4 running devices, and the ios running limit is 3, leaving room for 3",
        platform: "ios",
        reason: "over-limit",
        remedy: "lower the counts of the ios warmPool.targets, or raise the ios running limit",
        target: "ios targets",
      },
    ]);
  });

  it("names the reserve a platform's limit holds back, and offers lowering it", async () => {
    const found = await findings({
      limit: { ios: 3 },
      reserve: { android: 0, ios: 1 },
      targets: [{ count: 3, model: "iPhone 17", platform: "ios" }],
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        message:
          "the ios targets want 3 running devices, and the ios running limit is 3, of which warmPool.reserveRunning holds 1, leaving room for 2",
        remedy:
          "lower the counts of the ios warmPool.targets, raise the ios running limit, or lower warmPool.reserveRunning",
      }),
    ]);
  });

  it("names the summed reserves in the machine's finding", async () => {
    const found = await findings({
      limit: { android: 5, global: 4, ios: 5 },
      reserve: { android: 1, ios: 1 },
      targets: [
        { count: 2, model: "iPhone 17", platform: "ios" },
        { count: 1, model: "Pixel 8", platform: "android" },
      ],
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        message:
          "the targets want 3 running devices, and the running limit is 4, of which warmPool.reserveRunning holds 2, leaving room for 2",
        target: "all targets",
      }),
    ]);
  });

  it("caps a platform's reserve at its running limit, so a platform with no targets is not over it", async () => {
    const noTargets = await findings({
      limit: { global: 5, ios: 2 },
      reserve: { android: 0, ios: 4 },
    });
    expect(noTargets).toEqual([]);
    expect(
      await findings({
        limit: { global: 5, ios: 2 },
        reserve: { android: 0, ios: 4 },
        targets: [{ count: 1, model: "iPhone 17", platform: "ios" }],
      }),
    ).toEqual([
      expect.objectContaining({
        message:
          "the ios targets want 1 running devices, and the ios running limit is 2, of which warmPool.reserveRunning holds 2, leaving room for 0",
        platform: "ios",
      }),
    ]);
  });

  it("reports nothing for reserves that add up past the machine's limit when no target is configured", async () => {
    const limit = { android: 5, global: 4, ios: 5 };
    const reserve = { android: 2, ios: 3 };

    expect(await findings({ limit, reserve })).toEqual([]);
  });

  it("caps the machine's reserve at its running limit, so a target past it leaves room for zero and never below", async () => {
    const found = await findings({
      limit: { android: 5, global: 4, ios: 5 },
      reserve: { android: 2, ios: 3 },
      targets: [{ count: 1, model: "iPhone 17", platform: "ios" }],
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        message:
          "the targets want 1 running devices, and the running limit is 4, of which warmPool.reserveRunning holds 4, leaving room for 0",
        target: "all targets",
      }),
    ]);
  });

  it("prints no install command for a target whose OS is a range, which names no version to install", async () => {
    const found = await findings({
      figures: figuresOf([{ model: "iPhone 17", osVersion: ">=27", short: "runtime-missing" }]),
    });

    expect(found).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message: "no installed iOS runtime satisfies >=27",
        platform: "ios",
        reason: "runtime-missing",
        remedy:
          "run simlock component list --platform ios to see the versions, then simlock component install ios <version> for one inside >=27",
        target: "iPhone 17 / >=27 / full",
      },
    ]);
  });

  it("gives the driver's own reason for an Android level the model does not run, and tells a target with no level to name one", async () => {
    const found = await findings({
      figures: figuresOf([
        {
          model: "Pixel 9",
          osVersion: "34",
          platform: "android",
          short: "runtime-missing",
          unmeetable:
            "No installed system image fits Pixel 9 at Android 34: it needs Android 35 or newer",
        },
        {
          model: "Pixel 8",
          platform: "android",
          short: "runtime-missing",
          unmeetable: "No installed system image fits Pixel 8: no system image is installed",
        },
      ]),
      refusals: {
        android: new RuntimeMissingError("android", "default", { downloadable: false }),
      },
    });

    expect(
      found.map((finding) =>
        finding.kind === "warm-pool-target-unreachable"
          ? { message: finding.message, remedy: finding.remedy }
          : finding,
      ),
    ).toEqual([
      {
        message:
          "No installed system image fits Pixel 9 at Android 34: it needs Android 35 or newer",
        remedy: "change or remove the target in warmPool.targets",
      },
      {
        message: "Android runtime is not installed",
        remedy:
          "give the target an osVersion in warmPool.targets, or remove the target from warmPool.targets",
      },
    ]);
  });

  it("under downloads.policy never, names no component install, which the worker refuses, for a missing exact version, range or unnamed OS on either platform, says downloads are disabled, and keeps the catalog remedy of an unpaired model", async () => {
    const figures = figuresOf([
      { model: "iPhone 17", osVersion: "27.0", short: "runtime-missing" },
      { model: "Pixel 8", osVersion: "35", platform: "android", short: "runtime-missing" },
      { model: "iPhone 16", osVersion: ">=27", short: "runtime-missing" },
      { model: "iPhone 15", short: "runtime-missing" },
      { model: "Pixel 7", osVersion: ">=34", platform: "android", short: "runtime-missing" },
      { model: "Pixel 6", platform: "android", short: "runtime-missing" },
      { model: "iPhone 14", osVersion: "18.0", short: "runtime-missing" },
      { model: "iPhone 8", osVersion: "15.5", short: "runtime-missing" },
    ]);
    const driver = {
      availableOsVersions: ["18.0", "26.0"],
      knownModels: ["iPhone 14", "iPhone 15", "iPhone 16", "iPhone 17"],
      modelRuntimes: { "iPhone 14": ["26.0"] },
    };
    const remedies = async (downloads: Config["downloads"]["policy"]) =>
      (await findings({ downloads: { policy: downloads }, driver, figures })).flatMap((finding) =>
        finding.kind === "warm-pool-target-unreachable"
          ? [{ remedy: finding.remedy, target: finding.target }]
          : [],
      );

    expect((await remedies("on-request"))[0]).toStrictEqual({
      remedy: "run simlock component install ios 27.0",
      target: "iPhone 17 / 27.0 / full",
    });
    expect(await remedies("never")).toStrictEqual([
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install iOS 27.0 from Xcode, or remove the target from warmPool.targets',
        target: "iPhone 17 / 27.0 / full",
      },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install Android 35 with sdkmanager, or remove the target from warmPool.targets',
        target: "Pixel 8 / 35 / full",
      },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install an iOS runtime inside >=27 from Xcode, or remove the target from warmPool.targets',
        target: "iPhone 16 / >=27 / full",
      },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install an iOS runtime from Xcode, or remove the target from warmPool.targets',
        target: "iPhone 15 / full",
      },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install an Android runtime inside >=34 with sdkmanager, or remove the target from warmPool.targets',
        target: "Pixel 7 / >=34 / full",
      },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install an Android runtime with sdkmanager, or remove the target from warmPool.targets',
        target: "Pixel 6 / full",
      },
      { remedy: "run simlock catalog --platform ios", target: "iPhone 14 / 18.0 / full" },
      {
        remedy:
          'downloads are disabled on this worker (downloads.policy is "never"): install iOS 15.5 from Xcode, or remove the target from warmPool.targets',
        target: "iPhone 8 / 15.5 / full",
      },
    ]);
  });

  it("takes the platform's reserve off the room its targets have", async () => {
    const targets = [{ count: 3, model: "iPhone 17", platform: "ios" as const }];

    expect(await findings({ limit: { ios: 3 }, reserve: { android: 0, ios: 1 }, targets })).toEqual(
      [expect.objectContaining({ platform: "ios", reason: "over-limit" })],
    );
    expect(await findings({ limit: { ios: 3 }, targets })).toEqual([]);
  });

  it("reports one finding for targets that fit each platform but not the machine's running limit together", async () => {
    const found = await findings({
      limit: { android: 5, global: 3, ios: 5 },
      targets: [
        { count: 2, model: "iPhone 17", platform: "ios" },
        { count: 2, model: "Pixel 8", platform: "android" },
      ],
    });

    expect(found).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message:
          "the targets want 4 running devices, and the running limit is 3, leaving room for 3",
        reason: "over-limit",
        remedy: "lower the counts of the warmPool.targets, or raise the running limit",
        target: "all targets",
      },
    ]);
  });

  it("pins the unknown-model message and remedy, naming the model and the platform", async () => {
    const found = await findings({
      figures: figuresOf([
        {
          model: "Pixel 99",
          osVersion: "35",
          platform: "android",
          short: "unknown-model",
        },
      ]),
    });

    expect(found).toStrictEqual([
      {
        kind: "warm-pool-target-unreachable",
        message: "Pixel 99 is not a known Android model",
        platform: "android",
        reason: "unknown-model",
        remedy: "run simlock catalog --platform android to list the models",
        target: "Pixel 99 / 35 / full",
      },
    ]);
  });

  it("names an Android runtime as Android, and a target that names no OS without one", async () => {
    const found = await findings({
      figures: figuresOf([
        {
          model: "Pixel 8",
          osVersion: "35",
          platform: "android",
          short: "runtime-missing",
        },
        { model: "iPhone 17", short: "runtime-missing" },
        { model: "iPhone 99", short: "unknown-model" },
      ]),
    });

    expect(found).toStrictEqual([
      expect.objectContaining({
        message: "Android 35 is not installed",
        remedy: "run simlock component install android 35",
      }),
      {
        kind: "warm-pool-target-unreachable",
        message: "iOS runtime is not installed",
        platform: "ios",
        reason: "runtime-missing",
        remedy:
          "give the target an osVersion in warmPool.targets, or remove the target from warmPool.targets",
        target: "iPhone 17 / full",
      },
      expect.objectContaining({ target: "iPhone 99 / full" }),
    ]);
  });

  it.each([
    {
      model: "iPhone 17",
      platform: "ios",
      refusal: new RuntimeMissingError("ios", "default", { component: "latest" }),
      remedy: "run simlock component install ios latest",
      runtime: "iOS runtime",
    },
    {
      model: "iPhone 8",
      platform: "ios",
      refusal: new RuntimeMissingError("ios", "default", { component: "16" }),
      remedy: "run simlock component install ios 16",
      runtime: "iOS runtime",
    },
    {
      model: "Pixel 8",
      platform: "android",
      refusal: new RuntimeMissingError("android", "default", { downloadable: false }),
      remedy:
        "give the target an osVersion in warmPool.targets, or remove the target from warmPool.targets",
      runtime: "Android runtime",
    },
  ] as const)(
    "for a missing $platform target that names no OS, names the component the driver's refusal names, and no command with a placeholder or a list of installed versions when it names none ($model)",
    async ({ model, platform, refusal, remedy, runtime }) => {
      const found = await findings({
        figures: figuresOf([{ model, platform, short: "runtime-missing" }]),
        refusals: { [platform]: refusal },
      });

      expect(found).toStrictEqual([
        {
          kind: "warm-pool-target-unreachable",
          message: `${runtime} is not installed`,
          platform,
          reason: "runtime-missing",
          remedy,
          target: `${model} / full`,
        },
      ]);
    },
  );

  it("takes both reserves off the machine's room, and reports nothing for targets that exactly fill what is left", async () => {
    const reserve = { android: 1, ios: 1 };
    const targets = (ios: number) => [
      { count: ios, model: "iPhone 17", platform: "ios" as const },
      { count: 1, model: "Pixel 8", platform: "android" as const },
    ];
    const limit = { android: 5, global: 4, ios: 5 };

    expect(await findings({ limit, reserve, targets: targets(2) })).toEqual([
      expect.objectContaining({ reason: "over-limit", target: "all targets" }),
    ]);
    expect(await findings({ limit, reserve, targets: targets(1) })).toEqual([]);
    expect(
      await findings({
        limit: { ios: 3 },
        targets: [{ count: 3, model: "iPhone 17", platform: "ios" }],
      }),
    ).toEqual([]);
  });

  it("does not report a target short for ram-budget, or one that fits", async () => {
    const found = await findings({
      figures: figuresOf([{ model: "iPhone 17", osVersion: "26.0", short: "ram-budget" }]),
      targets: [{ count: 1, model: "iPhone 17", platform: "ios" }],
    });

    expect(found).toEqual([]);
  });

  it("reports nothing with the pool off", async () => {
    const found = await findings({
      enabled: false,
      figures: figuresOf([{ model: "iPhone 17", osVersion: "27.0", short: "runtime-missing" }]),
      limit: { ios: 1 },
      targets: [{ count: 5, model: "iPhone 17", platform: "ios" }],
    });

    expect(found).toEqual([]);
  });

  it("leaves the finding out of the doctor.reconciled event's driftFindings, which keeps the drift beside it", async () => {
    const clock = new FakeClock(10_000);
    const driver = new FakeDriver({ clock, platform: "ios" });
    driver.setManagedReality({
      devices: [
        {
          address: "simlock-orphan-address",
          deviceId: "simlock-orphan",
          driverData: { fakeDeviceId: "simlock-orphan" },
          runState: "running",
        },
      ],
      processes: [],
    });
    const eventBus = new EventBus(clock);
    const registry = await loadRegistry(clock, eventBus);
    const base = config();
    const doctor = new Doctor({
      decisions: new SerializedDecision(),
      clock,
      config: base,
      drivers: [driver],
      eventBus,
      registry,
      warmPool: {
        figures: () =>
          figuresOf([{ model: "iPhone 17", osVersion: "27.0", short: "runtime-missing" }]),
        runningCapacity: () => limits({}),
      },
    });

    const report = await doctor.reconcile();

    const reconciled = eventBus.replay().find((event) => event.event === "doctor.reconciled");
    expect(report.findings.map((finding) => finding.kind).sort()).toEqual([
      "orphan-device",
      "warm-pool-target-unreachable",
    ]);
    expect(reconciled?.payload).toMatchObject({ driftFindings: [{ kind: "orphan-device" }] });
    expect(reconciled?.payload).toHaveProperty("driftFindings.length", 1);
  });
});
