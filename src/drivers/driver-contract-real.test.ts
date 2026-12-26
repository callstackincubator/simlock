import { iosDriverOver } from "./ios/testing.js";
import { mkdtempSync, rmSync } from "node:fs";
import { arch, homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe } from "vitest";

import type { Driver, Platform } from "../driver-api/index.js";
import { driverContract, type DriverContractSubject } from "../driver-api/testing.js";
import { CryptoIdGenerator } from "../ports/ids/index.js";
import { NodeFilesystem } from "../ports/filesystem/index.js";
import { NodeProcessRunner, type ProcessRunner } from "../ports/process/index.js";
import { NodeProcessSupervisor } from "../ports/supervision/index.js";
import { NodeSqliteOpener, type SqliteDatabase } from "../ports/storage/index.js";
import { NodeTcpProbe } from "../ports/tcp/index.js";
import { SystemClock } from "../ports/clock/index.js";
import { requireNightlyReservation } from "../test-support/nightly-reservation.js";
import { androidSourceDataOwner } from "./android/index.js";
import { hostAbiFor } from "../shared/android-abi/index.js";
import { androidDriverOver } from "./android/testing.js";
import { iosSourceDataOwner } from "./ios/index.js";
import { avdConfigWritten, RecordingProcessRunner } from "./recording-process-runner.js";

/**
 * why: the driver contract on the real drivers: real simulators and emulators, minutes a case. It
 * runs in the reserved nightly step when `SIMLOCK_DRIVER_CONTRACT` names the platforms (`ios`,
 * `android`, `all`). `SIMLOCK_RECORD_TOOLS` names the folder that
 * gets what each tool printed, as for `record-tools.test.ts`.
 */
const wanted = (process.env.SIMLOCK_DRIVER_CONTRACT ?? "").split(",");
const runs = (platform: Platform): boolean => wanted.includes("all") || wanted.includes(platform);

const CASE_TIMEOUT_MS = 15 * 60_000;
// why: a port of its own, so the run never shares an adb server with a daemon on this machine.
const ADB_SERVER_PORT = 5_137;

async function sourceDatabase(): Promise<SqliteDatabase> {
  const database = await new NodeSqliteOpener().open(":memory:", { readOnly: false });
  for (const owner of [iosSourceDataOwner, androidSourceDataOwner]) {
    for (const migration of owner.migrations) database.exec(migration);
  }
  return database;
}

function runnerFor(home: string): ProcessRunner & { flush?: () => Promise<readonly string[]> } {
  const directory = process.env.SIMLOCK_RECORD_TOOLS;
  if (directory === undefined) return new NodeProcessRunner();
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  return new RecordingProcessRunner({
    directory,
    filesystem: new NodeFilesystem(),
    inner: new NodeProcessRunner(),
    scrub: {
      [homedir()]: "<home>",
      [home]: "<root>",
      ...(sdk === undefined ? {} : { [sdk]: "<sdk>" }),
    },
    written: avdConfigWritten,
  });
}

async function realDriver(
  platform: Platform,
  home: string,
  runner: ProcessRunner,
): Promise<Driver> {
  const common = {
    clock: new SystemClock(),
    database: await sourceDatabase(),
    filesystem: new NodeFilesystem({ processRunner: new NodeProcessRunner() }),
    idGenerator: new CryptoIdGenerator(),
    instanceId: "simlock-driver-contract",
    processRunner: runner,
    simlockHome: home,
    ...(process.getuid === undefined ? {} : { uid: process.getuid() }),
    pid: process.pid,
  };
  if (platform === "ios") {
    return iosDriverOver({ ...common, driverConfig: {} });
  }
  return androidDriverOver({
    ...common,
    driverConfig: { adbServerPort: ADB_SERVER_PORT },
    env: process.env,
    homeDirectory: homedir(),
    hostAbi: hostAbiFor(arch()),
    processSupervisor: new NodeProcessSupervisor({
      platform: process.platform,
      processRunner: runner,
    }),
    tcpProbe: new NodeTcpProbe(),
  });
}

async function subject(platform: Platform, model: string): Promise<DriverContractSubject> {
  const home = mkdtempSync(join(tmpdir(), `simlock-driver-contract-${platform}-`));
  const runner = runnerFor(home);
  const driver = await realDriver(platform, home, runner).catch((error: unknown) => {
    rmSync(home, { force: true, recursive: true });
    throw error;
  });
  return {
    // why: the contract destroys its device before this; each step here still runs when one before it fails.
    dispose: async () => {
      try {
        // why: a seed the provision made is a simulator or an AVD of its own; it goes before its folder.
        for (const source of await driver.listSources()) await driver.destroySource(source.id);
      } finally {
        try {
          await driver.dispose?.();
        } finally {
          try {
            await runner.flush?.();
          } finally {
            rmSync(home, { force: true, recursive: true });
          }
        }
      }
    },
    driver,
    request: { model, platform },
  };
}

const missingOsVersion = process.env.SIMLOCK_DRIVER_CONTRACT_MISSING_OS;

for (const [platform, model, passthrough] of [
  ["ios", "iPhone 17", { allowed: ["list"], refused: ["delete", "all"], tool: "simctl" }],
  ["android", "Pixel 9", { allowed: ["devices"], refused: ["kill-server"], tool: "adb" }],
] as const) {
  const modelOverride = process.env[`SIMLOCK_DRIVER_CONTRACT_${platform.toUpperCase()}_MODEL`];
  describe.runIf(process.env.SIMLOCK_DRIVER_CONTRACT !== undefined && runs(platform))(
    platform,
    () => {
      beforeAll(requireNightlyReservation);
      driverContract(`the real ${platform} driver`, {
        make: () => subject(platform, modelOverride ?? model),
        ...(missingOsVersion === undefined ? {} : { missingOsVersion }),
        passthrough,
        tags: ["slow", platform],
        timeoutMs: CASE_TIMEOUT_MS,
      });
    },
  );
}
