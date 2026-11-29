import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

import { FakeClock } from "../ports/index.js";
import type { Driver } from "./driver.js";
import type { Platform } from "./domain.js";
import { FakeDriver } from "./testing.js";
import { driverContract } from "./test-driver-contract.js";

// why: the out-of-process fake imports the built package, which the unit lane never builds; here it gets the source it was built from, so both fakes throw one set of classes.
vi.mock("../../dist/core/index.js", () => import("./index.js"));
vi.mock("../../dist/ports/index.js", () => import("../ports/index.js"));

const MODEL: Readonly<Record<Platform, string>> = { android: "Pixel 9", ios: "iPhone 16" };
const PASSTHROUGH = {
  android: { allowed: ["devices"], refused: ["kill-server"], tool: "adb" },
  ios: { allowed: ["list"], refused: ["delete", "all"], tool: "simctl" },
} as const;

for (const platform of ["ios", "android"] as const) {
  driverContract(`FakeDriver (${platform})`, {
    make: async () => ({
      dispose: async () => {},
      driver: new FakeDriver({
        availableOsVersions: ["17.0", "18.0"],
        clock: new FakeClock(),
        knownModels: [MODEL[platform]],
        platform,
      }),
      request: { model: MODEL[platform], platform },
    }),
    missingOsVersion: "99.0",
  });

  driverContract(`the out-of-process fake (${platform})`, {
    make: async () => {
      const home = mkdtempSync(join(tmpdir(), "simlock-driver-contract-"));
      const scriptPath = join(home, "script.json");
      writeFileSync(
        scriptPath,
        JSON.stringify({
          [platform]: { availableOsVersions: ["17.0", "18.0"], knownModels: [MODEL[platform]] },
        }),
      );
      return {
        dispose: async () => rmSync(home, { force: true, recursive: true }),
        driver: await outOfProcessFake(platform, scriptPath),
        request: { model: MODEL[platform], platform },
      };
    },
    missingOsVersion: "99.0",
    passthrough: PASSTHROUGH[platform],
  });
}

// why: named through a variable so the project's type check, which has no built package to read, does not follow it; the lane's own type check covers the fake.
async function outOfProcessFake(platform: Platform, scriptPath: string): Promise<Driver> {
  const file: string = "../../e2e/fake-driver/fake-driver.js";
  const module = (await import(file)) as {
    readonly OutOfProcessFakeDriver: new (options: {
      readonly clock: FakeClock;
      readonly logPath: undefined;
      readonly platform: Platform;
      readonly scriptPath: string;
    }) => Driver;
  };
  return new module.OutOfProcessFakeDriver({
    clock: new FakeClock(),
    logPath: undefined,
    platform,
    scriptPath,
  });
}
