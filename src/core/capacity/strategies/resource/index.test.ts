import { describe, expect, it } from "vitest";

import { FakeSystemStats } from "../../../../ports/stats/index.js";
import type { CapacityDevice, CapacityStrategy } from "../../strategy.js";
import { resourceStrategy, type ResourceStrategyOptions } from "./index.js";

const gibibyte = 1024 ** 3;

const options: ResourceStrategyOptions = {
  limits: {
    android: { maxDevices: 4, maxRunning: 2 },
    ios: { maxDevices: 1, maxRunning: 1 },
    maxRunning: 2,
  },
  ramBudget: { androidBytesPerDevice: 4 * gibibyte, iosBytesPerDevice: 1.5 * gibibyte },
};

function withRam(totalRamBytes: number): CapacityStrategy {
  return resourceStrategy.create(options, new FakeSystemStats({ cpuCount: 8, totalRamBytes }));
}

describe("resource strategy defaults", () => {
  it("derives device limits from the machine", () => {
    const defaults = resourceStrategy.defaults(
      new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 32 * gibibyte,
      }),
    );

    expect(defaults.limits).toEqual({
      android: { maxDevices: 2, maxRunning: 2 },
      ios: { maxDevices: 4, maxRunning: 4 },
      maxRunning: 6,
    });
    expect(defaults.ramBudget).toEqual({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 1.5 * gibibyte,
    });
  });

  it("keeps at least one device per platform on a small machine", () => {
    const defaults = resourceStrategy.defaults(
      new FakeSystemStats({ cpuCount: 1, totalRamBytes: 2 * gibibyte }),
    );

    expect(defaults.limits.ios.maxDevices).toBe(1);
    expect(defaults.limits.android.maxDevices).toBe(1);
  });
});

describe("resource strategy backend RAM figures", () => {
  const withBackends = (backendBytesPerDevice: Readonly<Record<string, number>>) =>
    resourceStrategy.create(
      {
        ...options,
        backendBytesPerDevice,
        ramBudget: { ...options.ramBudget, iosSlimBytesPerDevice: 0.5 * gibibyte },
      },
      new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
    );

  it("counts a device of a backend with its own figure at that figure, and every other device at its platform's", () => {
    const strategy = withBackends({ redroid: 6 * gibibyte });
    const used = (device: CapacityDevice) => strategy.ramBudget([device])?.usedBytes;

    const cases: readonly [string, CapacityDevice, number][] = [
      [
        "a backend in the map",
        { backend: "redroid", mode: "full", platform: "android", state: "ready" },
        6 * gibibyte,
      ],
      [
        "a backend not in the map",
        { backend: "avd", mode: "full", platform: "android", state: "ready" },
        4 * gibibyte,
      ],
      ["no backend", { mode: "full", platform: "android", state: "ready" }, 4 * gibibyte],
      ["a slim iOS device", { mode: "slim", platform: "ios", state: "ready" }, 0.5 * gibibyte],
    ];
    for (const [name, device, bytes] of cases) expect(used(device), name).toBe(bytes);

    const full: CapacityDevice[] = [
      { mode: "full", platform: "android", state: "ready" },
      { mode: "full", platform: "android", state: "ready" },
    ];
    const tight = resourceStrategy.create(
      { ...options, backendBytesPerDevice: { redroid: 6 * gibibyte } },
      new FakeSystemStats({ cpuCount: 8, totalRamBytes: 16 * gibibyte }),
    );
    expect(tight.canProvision({ mode: "full", platform: "android" }, full)).toEqual({ ok: true });
    expect(tight.canProvision({ backend: "avd", mode: "full", platform: "android" }, full)).toEqual(
      { ok: true },
    );
    expect(
      tight.canProvision({ backend: "redroid", mode: "full", platform: "android" }, full),
    ).toEqual({ ok: false, reason: "ram-budget" });
  });
});

describe("resource strategy provisioning", () => {
  it("refuses provisioning at the platform device limit", () => {
    const devices: CapacityDevice[] = [{ mode: "full" as const, platform: "ios", state: "ready" }];

    expect(withRam(32 * gibibyte).canProvision({ mode: "full", platform: "ios" }, devices)).toEqual(
      {
        ok: false,
        reason: "device-limit",
      },
    );
  });

  it("refuses provisioning when another device would exceed the RAM budget", () => {
    const devices: CapacityDevice[] = [
      { mode: "full" as const, platform: "android", state: "ready" },
    ];

    expect(
      withRam(11 * gibibyte).canProvision({ mode: "full", platform: "android" }, devices),
    ).toEqual({
      ok: false,
      reason: "ram-budget",
    });
  });

  it("accounts for active devices on both platforms in the shared RAM budget", () => {
    const devices: CapacityDevice[] = [
      { mode: "full" as const, platform: "android", state: "ready" },
    ];

    expect(withRam(9 * gibibyte).canProvision({ mode: "full", platform: "ios" }, devices)).toEqual({
      ok: false,
      reason: "ram-budget",
    });
  });

  it("permits provisioning when allocation exactly reaches the RAM budget", () => {
    const devices: CapacityDevice[] = [
      { mode: "full" as const, platform: "android", state: "ready" },
    ];

    expect(
      withRam(9.5 * gibibyte).canProvision({ mode: "full", platform: "ios" }, devices),
    ).toEqual({ ok: true });
  });

  it("reports the managed-device ceiling per platform", () => {
    const strategy = withRam(32 * gibibyte);

    expect(strategy.deviceLimit("ios")).toBe(1);
    expect(strategy.deviceLimit("android")).toBe(4);
  });
});

describe("resource strategy running capacity", () => {
  it("counts only running lifecycle states and reservations", () => {
    expect(
      withRam(32 * gibibyte).runningCapacity(
        [
          { mode: "full" as const, platform: "ios", state: "ready" },
          { mode: "full" as const, platform: "android", state: "shutdown" },
          { mode: "full" as const, platform: "android", state: "deleted" },
        ],
        ["android"],
      ),
    ).toEqual({
      global: { maxRunning: 2, overLimit: false, reserved: 1, running: 1 },
      ios: { maxRunning: 1, overLimit: false, reserved: 0, running: 1 },
      android: { maxRunning: 2, overLimit: false, reserved: 1, running: 0 },
    });
  });

  it("requires both global and platform room", () => {
    const strategy = withRam(32 * gibibyte);
    const globallyFull = [
      { mode: "full" as const, platform: "ios", state: "ready" },
      { mode: "full" as const, platform: "android", state: "ready" },
    ] as const;

    expect(strategy.canReserveRunning("android", globallyFull, [])).toEqual({
      ok: false,
      reason: "global-running-limit",
    });
    expect(
      strategy.canReserveRunning(
        "ios",
        [{ mode: "full" as const, platform: "ios", state: "leased" }],
        [],
      ),
    ).toEqual({
      ok: false,
      reason: "platform-running-limit",
    });
  });
});

describe("resource strategy RAM budget by mode", () => {
  const roomy = {
    android: { maxDevices: 20, maxRunning: 20 },
    ios: { maxDevices: 20, maxRunning: 20 },
    maxRunning: 40,
  };

  function sized(ramBudget: ResourceStrategyOptions["ramBudget"]): CapacityStrategy {
    return resourceStrategy.create(
      { limits: roomy, ramBudget },
      new FakeSystemStats({
        cpuCount: 8,
        totalRamBytes: 12 * gibibyte,
      }),
    );
  }

  const device = (
    platform: "ios" | "android",
    mode: "slim" | "full",
    state = "ready",
  ): CapacityDevice => ({ mode, platform, state });

  function admitted(strategy: CapacityStrategy, mode: "slim" | "full"): number {
    const devices: CapacityDevice[] = [];
    while (strategy.canProvision({ mode: "full", platform: "ios" }, devices).ok) {
      devices.push(device("ios", mode));
    }
    expect(strategy.canProvision({ mode: "full", platform: "ios" }, devices)).toEqual({
      ok: false,
      reason: "ram-budget",
    });
    return devices.length;
  }

  it("admits more slim devices than full ones under one budget, refusing the first past it in either mode", () => {
    const strategy = sized({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 2 * gibibyte,
      iosSlimBytesPerDevice: gibibyte,
    });

    expect(admitted(strategy, "full")).toBe(4);
    expect(admitted(strategy, "slim")).toBe(7);
  });

  it("refuses booting a shut-down slim device with ram-budget when its full size does not fit, and allows it when it does", () => {
    const strategy = sized({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 2 * gibibyte,
      iosSlimBytesPerDevice: gibibyte,
    });
    const shutdown = device("ios", "slim", "shutdown");
    // why: 6 GiB used of 8 (the shut-down device holds none): booting adds its full 2 GiB.
    const fits = [shutdown, device("ios", "full"), device("ios", "full"), device("ios", "full")];
    expect(strategy.canBoot(shutdown, fits)).toEqual({ ok: true });
    // why: 7 GiB used: the same boot would reach 9.
    expect(strategy.canBoot(shutdown, [...fits, device("ios", "slim")])).toEqual({
      ok: false,
      reason: "ram-budget",
    });
  });

  it("charges booting a shut-down full device its whole size, refusing it only when that no longer fits", () => {
    const strategy = sized({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 3 * gibibyte,
      iosSlimBytesPerDevice: gibibyte,
    });
    const shutdown = device("ios", "full", "shutdown");

    expect(strategy.canBoot(shutdown, [shutdown, device("ios", "full")])).toEqual({ ok: true });
    expect(
      strategy.canBoot(shutdown, [shutdown, device("ios", "full"), device("ios", "full")]),
    ).toEqual({ ok: false, reason: "ram-budget" });
  });

  it("counts slim and full devices on both platforms at the sum of each device's own size", () => {
    const strategy = sized({
      androidBytesPerDevice: 3 * gibibyte,
      androidSlimBytesPerDevice: 2 * gibibyte,
      iosBytesPerDevice: 1.5 * gibibyte,
      iosSlimBytesPerDevice: 0.5 * gibibyte,
    });
    const devices = [
      device("ios", "full"),
      device("ios", "slim"),
      device("android", "full"),
      device("android", "slim"),
    ];

    expect(strategy.ramBudget(devices)?.usedBytes).toBe(7 * gibibyte);
  });

  it("counts a slim device at the platform's configured full size when no slim size is set", () => {
    const strategy = sized({
      androidBytesPerDevice: 3 * gibibyte,
      iosBytesPerDevice: 2.5 * gibibyte,
    });

    expect(strategy.ramBudget([device("ios", "slim")])?.usedBytes).toBe(2.5 * gibibyte);
    expect(strategy.ramBudget([device("android", "slim")])?.usedBytes).toBe(3 * gibibyte);
    expect(admitted(strategy, "slim")).toBe(admitted(strategy, "full"));
    const shutdown = device("ios", "slim", "shutdown");
    expect(
      strategy.canBoot(shutdown, [shutdown, device("ios", "full"), device("ios", "full")]),
    ).toEqual({
      ok: true,
    });
  });

  it("reports the limit as total RAM minus the reserve, use over devices neither deleted nor shut down, and over only past the limit", () => {
    const strategy = sized({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 2 * gibibyte,
    });
    const atLimit = [
      device("android", "full"),
      device("ios", "full", "shutdown"),
      device("ios", "full", "provisioning"),
      device("ios", "full", "deleted"),
    ];

    expect(strategy.ramBudget(atLimit)).toEqual({
      limitBytes: 8 * gibibyte,
      overLimit: false,
      usedBytes: 6 * gibibyte,
    });
    expect(strategy.ramBudget([...atLimit, device("android", "full")])).toEqual({
      limitBytes: 8 * gibibyte,
      overLimit: true,
      usedBytes: 10 * gibibyte,
    });
  });

  it("creates no device in either mode while the budget is over its limit", () => {
    const strategy = sized({
      androidBytesPerDevice: 4 * gibibyte,
      iosBytesPerDevice: 3 * gibibyte,
      iosSlimBytesPerDevice: 0,
    });
    const over = [device("ios", "full"), device("ios", "full"), device("ios", "full")];

    expect(strategy.ramBudget(over)?.overLimit).toBe(true);
    for (const mode of ["slim", "full"] as const) {
      expect(strategy.canProvision({ mode, platform: "ios" }, over)).toEqual({
        ok: false,
        reason: "ram-budget",
      });
    }
  });
});
