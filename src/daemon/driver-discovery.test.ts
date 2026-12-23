import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Config } from "../core/config/index.js";
import { OWNED_ROOT_MARKER_FILE, type OwnedRootError } from "../drivers/device-root/index.js";
import { androidDriverConfig } from "../drivers/android/index.js";
import {
  binaries,
  fakeBackendFactory,
  installedImage,
  memoryAndroidSourceDatabase,
  withWindowsExtension,
} from "../drivers/android/testing.js";
import { androidBackendFactories, type AndroidBackendFactory } from "../drivers/android/index.js";
import { BackendNotRunningError, BackendRejectedError, type Driver } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { IosSimctlDriver, iosDriverConfig } from "../drivers/ios/index.js";
import { EventBus } from "../bus/index.js";
import { loadTestRegistry } from "../core/testing.js";
import { CryptoIdGenerator, type IdGenerator } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakePublishedListReader } from "../ports/http/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import type { SqliteDatabase } from "../ports/storage/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import {
  appleList,
  memorySourceDatabase,
  plantReadySeed,
  plantSource,
  publishAppleList,
} from "../drivers/ios/testing.js";
import { promiseState } from "../test-support/promise-state.js";
import { deviceModeWiring, modelPreferenceWiring, processRunnerFor } from "./worker-composition.js";
import {
  discoverDrivers,
  logAndroidDiagnostic,
  emitSlimDiagnostic,
  type DriverDiscoveryContext,
} from "./driver-discovery.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { createBackendStartSink } from "./backend-start-sink.js";
import { SIMLOCK_HOME, start, stopDaemons, writeModule } from "./test-main.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

afterEach(stopDaemons);

async function emptyRegistry() {
  const clock = new FakeClock();
  return loadTestRegistry({
    clock,
    eventBus: new EventBus(clock),
    idGenerator: new CryptoIdGenerator(),
  });
}

function backendsOf(driver: Driver | undefined): readonly string[] {
  if (driver?.backends === undefined) throw new Error("the platform driver lists no backends");
  return driver.backends();
}

function drainedOf(driver: Driver | undefined): readonly string[] {
  if (driver?.drainedBackends === undefined)
    throw new Error("the platform driver lists no drained backends");
  return driver.drainedBackends();
}

// why: a part of a decomposed module (ADR 0063 §2): driver discovery and the worker's wiring helpers are `driver-discovery.ts` and `worker-composition.ts`, parts of the daemon's composition root.
describe("discoverDrivers", () => {
  it("builds no Android driver when the SDK cannot be found", async () => {
    const logger = new JsonLinesLogger({
      clock: new FakeClock(),
      level: "debug",
      sink: new MemoryLogSink(),
    });
    const filesystem = new MemoryFilesystem();

    const { drivers } = await discoverDrivers({
      database: await memorySourceDatabase(),
      clock: new FakeClock(),
      driversConfig: {},
      eventBus: new EventBus(new FakeClock()),
      filesystem,
      hostArch: "arm64",
      hostPlatform: "linux",
      idGenerator: new CryptoIdGenerator(),
      instanceId: "instance-1",
      logger,
      processRunner: new ScriptedProcessRunner([]),
      processSupervisor: new FakeProcessSupervisor(),
      publishedLists: new FakePublishedListReader(),
      registry: await emptyRegistry(),
      simlockHome: "/home/.simlock",
      tcpProbe: new FakeTcpProbe(),
    });

    expect(drivers.some((driver) => driver.platform === "android")).toBe(false);
  });

  it("does not look for simulators on a host that has no simctl", async () => {
    const { drivers, rejections } = await discoverIos({ hostPlatform: "linux" });

    expect(drivers.some((driver) => driver.platform === "ios")).toBe(false);
    // why: Nothing refused anything here: a host without Xcode is not a fail-closed refusal
    // and must not be reported as one.
    expect(rejections).toEqual([]);
  });

  it("builds no iOS prerequisite check on a host that is not macOS, and an Android one", async () => {
    const { prerequisiteChecks } = await discoverIos({ hostPlatform: "linux" });

    expect(prerequisiteChecks.map((check) => check.platform)).toEqual(["android"]);
  });

  it("asks Docker about Redroid in the Android prerequisite check only when the worker lists redroid, aimed at android.redroid's context", async () => {
    const discoverWith = async (
      virtualDevices: boolean | readonly string[],
      runner: ScriptedProcessRunner,
      hostPlatform: NodeJS.Platform = "linux",
    ) => {
      const { prerequisiteChecks } = await discoverDrivers({
        androidVirtualDevices: virtualDevices,
        clock: new FakeClock(),
        database: await memorySourceDatabase(),
        driversConfig: {},
        eventBus: new EventBus(new FakeClock()),
        filesystem: new MemoryFilesystem(),
        hostArch: "arm64",
        hostPlatform,
        idGenerator: new CryptoIdGenerator(),
        instanceId: "instance-1",
        logger: new JsonLinesLogger({
          clock: new FakeClock(),
          level: "debug",
          sink: new MemoryLogSink(),
        }),
        processRunner: runner,
        processSupervisor: new FakeProcessSupervisor(),
        publishedLists: new FakePublishedListReader(),
        redroidSettings: { bytesPerDevice: 1, context: "colima", host: "tcp://engine:2375" },
        registry: await emptyRegistry(),
        simlockHome: "/home/.simlock",
        tcpProbe: new FakeTcpProbe(),
      });
      return await prerequisiteChecks.find((check) => check.platform === "android")!.check();
    };
    const unlisted = new ScriptedProcessRunner([]);
    const phonesOnly = await discoverWith(["avd"], unlisted);
    expect(phonesOnly.map((found) => found.prerequisite)).toEqual(["android-sdk"]);
    expect(unlisted.calls).toEqual([]);

    const listed = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["--context", "colima", "info", "--format", "{{.OSType}} {{.Architecture}}"],
        },
        stdoutLines: ["windows amd64"],
      },
    ]);
    const withRedroid = await discoverWith(["avd", "redroid"], listed);
    expect(withRedroid.map((found) => found.prerequisite)).toEqual([
      "android-sdk",
      "redroid-engine-not-linux",
    ]);
    expect(listed.calls[0]?.options.env?.DOCKER_HOST).toBe("tcp://engine:2375");

    const colima = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["--context", "colima", "info", "--format", "{{.OSType}} {{.Architecture}}"],
        },
        stdoutLines: ["linux aarch64"],
      },
      {
        match: {
          command: "docker",
          args: [
            "--context",
            "colima",
            "run",
            "--rm",
            "alpine:3.20",
            "grep",
            "-w",
            "binder",
            "/proc/filesystems",
          ],
        },
        result: { code: 1, stderr: "", stdout: "" },
      },
    ]);
    const onAMac = await discoverWith(["avd", "redroid"], colima, "darwin");
    expect(onAMac.find((found) => found.prerequisite === "redroid-binder-missing")?.remedy).toMatch(
      /^colima ssh/,
    );
  });

  it("asks a worker that lists only redroid for adb alone in the Android prerequisite check (#2399): nothing with adb on the PATH and no SDK, one adb finding with no adb anywhere, a phones-only worker the same, and the whole SDK once avd is listed too", async () => {
    const engineAnswers = () =>
      new ScriptedProcessRunner([
        {
          match: { command: "docker", args: ["info", "--format", "{{.OSType}} {{.Architecture}}"] },
          stdoutLines: ["linux aarch64"],
        },
        {
          match: {
            command: "docker",
            args: ["run", "--rm", "alpine:3.20", "grep", "-w", "binder", "/proc/filesystems"],
          },
          stdoutLines: ["nodev\tbinder"],
        },
      ]);
    const androidFindings = async (
      virtualDevices: boolean | readonly string[],
      adbOnPath: boolean,
    ): Promise<readonly { prerequisite: string; message: string; remedy: string }[]> => {
      const filesystem = new MemoryFilesystem();
      // why: a root another instance owns refuses the Android driver before it runs adb, so the runner sees only the check's calls; the check is built whether the driver started or not.
      await filesystem.mkdirp(ANDROID_ROOT);
      await filesystem.writeFileAtomic(
        join(ANDROID_ROOT, OWNED_ROOT_MARKER_FILE),
        JSON.stringify({
          instanceId: "someone-else",
          owner: "simlock",
          platform: "android",
          schemaVersion: 1,
        }),
      );
      if (adbOnPath) {
        await filesystem.mkdirp("/opt/platform-tools");
        await filesystem.writeFileAtomic(
          withWindowsExtension("/opt/platform-tools/adb", process.platform, ".exe"),
          "binary",
        );
      }
      const previousPath = process.env.PATH;
      process.env.PATH = ["/usr/bin", "/opt/platform-tools"].join(delimiter);
      try {
        const { prerequisiteChecks } = await discoverDrivers({
          androidVirtualDevices: virtualDevices,
          clock: new FakeClock(),
          database: await memorySourceDatabase(),
          driversConfig: {},
          eventBus: new EventBus(new FakeClock()),
          filesystem,
          hostArch: "arm64",
          hostPlatform: "linux",
          idGenerator: new CryptoIdGenerator(),
          instanceId: "instance-1",
          logger: new JsonLinesLogger({
            clock: new FakeClock(),
            level: "debug",
            sink: new MemoryLogSink(),
          }),
          processRunner: engineAnswers(),
          processSupervisor: new FakeProcessSupervisor(),
          publishedLists: new FakePublishedListReader(),
          registry: await emptyRegistry(),
          simlockHome: SIMLOCK_HOME,
          tcpProbe: new FakeTcpProbe(),
        });
        return await prerequisiteChecks.find((check) => check.platform === "android")!.check();
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    };

    expect(await androidFindings(["redroid"], true), "redroid only, adb on the PATH").toEqual([]);

    const noAdb = await androidFindings(["redroid"], false);
    expect(
      noAdb.map((found) => found.prerequisite),
      "redroid only, no adb anywhere",
    ).toEqual(["android-platform-tools"]);
    expect(noAdb[0]?.message).toContain("adb");
    expect(noAdb[0]?.remedy).toContain("PATH");

    expect(await androidFindings(false, true), "phones only, adb on the PATH").toEqual([]);
    expect(
      (await androidFindings(false, false)).map((found) => found.prerequisite),
      "phones only, no adb anywhere",
    ).toEqual(["android-platform-tools"]);

    expect(
      (await androidFindings(["avd", "redroid"], true)).map((found) => found.prerequisite),
      "avd and redroid, adb on the PATH and no SDK",
    ).toEqual(["android-sdk"]);
  });

  it("builds both prerequisite checks on macOS, whether or not a driver started", async () => {
    // why: The refused root costs the iOS driver; it must not cost the check that explains it.
    const { drivers, prerequisiteChecks } = await discoverIos({
      filesystem: await foreignOwnedRoot(),
    });

    expect(drivers.some((driver) => driver.platform === "ios")).toBe(false);
    expect(prerequisiteChecks.map((check) => check.platform)).toEqual(["ios", "android"]);
  });

  it("starts the iOS driver on a host with simctl, with the root it validated", async () => {
    const filesystem = new MemoryFilesystem();

    const { drivers, rejections } = await discoverIos({ filesystem });

    expect(rejections).toEqual([]);
    expect(drivers.find((driver) => driver.platform === "ios")?.deviceRoot).toBe(IOS_ROOT);
  });

  it("publishes the refusal as the payload docs/internal/EVENTS.md documents for driver.root-rejected", async () => {
    const filesystem = await foreignOwnedRoot();
    const refusal = await refusedRoot(filesystem);

    const { rejections } = await discoverIos({ filesystem });

    // why: Built from a real `OwnedRootError`, key by key: the payload is a wire contract
    // `simlock events --json` publishes, so renaming `root` has to fail here.
    expect(rejections[0]).toEqual({
      event: "driver.root-rejected",
      // why: the wrappers this platform would have answered to, so a request for `simctl` or
      // `devicectl` can say why the driver is missing instead of reading as "this host has no
      // Xcode".
      passthroughTools: ["simctl", "devicectl"],
      payload: { platform: "ios", reason: "wrong-instance", root: IOS_ROOT },
      platform: "ios",
      reason: "wrong-instance",
      summary: refusal.message,
    });
  });

  it("refuses a sandboxed worker's iOS on a Mac the sandbox was not checked on, as the driver.sandbox-rejected payload EVENTS.md documents, and logs it", async () => {
    const sink = new MemoryLogSink();
    const { drivers, rejections } = await discoverIos({
      iosConfig: {
        ...iosDriverConfig.defaults,
        sandbox: { enabled: true, reversePorts: [8081] },
      },
      processRunner: new ScriptedProcessRunner([
        {
          match: { command: "sysctl", args: ["-n", "hw.optional.arm64"] },
          result: { code: 0, stderr: "", stdout: "0\n" },
        },
      ]),
      sink,
    });

    expect(drivers.some((driver) => driver.platform === "ios")).toBe(false);
    expect(rejections).toEqual([
      {
        event: "driver.sandbox-rejected",
        passthroughTools: ["simctl", "devicectl"],
        payload: {
          detail: "the iOS sandbox runs on Apple silicon only",
          platform: "ios",
          reason: "not-apple-silicon",
        },
        platform: "ios",
        reason: "not-apple-silicon",
        summary: "the iOS sandbox runs on Apple silicon only",
      },
    ]);
    expect(sink.records.map((record) => record.message)).toContain(
      "Skipped iOS driver: sandbox rejected",
    );
  });

  it("offers a cleanup driver for Simlock's own iOS set when the driver refuses with device-set-changed or invalid-device-set, only while that set is owned by this instance", async () => {
    const ownedBy = async (instanceId: string | undefined, root = IOS_ROOT) => {
      const filesystem = new MemoryFilesystem();
      if (instanceId === undefined) return filesystem;
      await filesystem.mkdirp(root);
      await filesystem.writeFileAtomic(
        join(root, OWNED_ROOT_MARKER_FILE),
        JSON.stringify({ instanceId, owner: "simlock", platform: "ios", schemaVersion: 1 }),
      );
      return filesystem;
    };
    const headlessFalse = {
      ...iosDriverConfig.defaults,
      simulator: { audio: true, createTimeoutMs: 30_000, headless: false },
    };
    const leftover = async () => {
      const filesystem = await ownedBy(INSTANCE_ID);
      await filesystem.mkdirp(join(IOS_ROOT, "00000000-0000-0000-0000-000000000001"));
      return filesystem;
    };
    const unreadable = await ownedBy(INSTANCE_ID);
    unreadable.defineFailure(IOS_ROOT, "EACCES");
    const cases: readonly [
      string,
      MemoryFilesystem,
      Parameters<typeof discoverIos>[0],
      string,
      string | undefined,
    ][] = [
      [
        "headless false, set owned",
        await ownedBy(INSTANCE_ID),
        { iosConfig: headlessFalse },
        "invalid-device-set",
        IOS_ROOT,
      ],
      [
        "leftovers after a switch to default",
        await leftover(),
        { driversConfig: { ios: { deviceSet: "default" } } },
        "device-set-changed",
        IOS_ROOT,
      ],
      [
        "headless false, set owned at the configured deviceRoot",
        await ownedBy(INSTANCE_ID, CUSTOM_IOS_ROOT),
        { driversConfig: { ios: { deviceRoot: CUSTOM_IOS_ROOT } }, iosConfig: headlessFalse },
        "invalid-device-set",
        CUSTOM_IOS_ROOT,
      ],
      [
        "default, set owned but unreadable",
        unreadable,
        { driversConfig: { ios: { deviceSet: "default" } } },
        "unreadable",
        undefined,
      ],
      [
        "headless false, set owned, sandbox on and refused",
        await ownedBy(INSTANCE_ID),
        {
          iosConfig: {
            ...headlessFalse,
            sandbox: { enabled: true, reversePorts: [8081] },
          },
          processRunner: new ScriptedProcessRunner([
            {
              match: { command: "sysctl", args: ["-n", "hw.optional.arm64"] },
              result: { code: 0, stderr: "", stdout: "0\n" },
            },
          ]),
        },
        "invalid-device-set",
        undefined,
      ],
      [
        "headless false, no set on disk",
        await ownedBy(undefined),
        { iosConfig: headlessFalse },
        "invalid-device-set",
        undefined,
      ],
      [
        "headless false, set owned by another",
        await ownedBy("someone-else"),
        { iosConfig: headlessFalse },
        "invalid-device-set",
        undefined,
      ],
    ];

    for (const [name, filesystem, overrides, reason, offeredRoot] of cases) {
      const { cleanupDrivers, drivers, rejections } = await discoverIos({
        ...overrides,
        filesystem,
      });

      expect(
        rejections.map((rejection) => rejection.platform),
        name,
      ).toContain("ios");
      expect(rejections.find((rejection) => rejection.platform === "ios")?.reason, name).toBe(
        reason,
      );
      expect(
        drivers.some((driver) => driver.platform === "ios"),
        name,
      ).toBe(false);
      expect(
        cleanupDrivers.map((driver) => [driver.platform, driver.deviceRoot]),
        name,
      ).toEqual(offeredRoot === undefined ? [] : [["ios", offeredRoot]]);
      // why: a refused start that finds no set must not leave one behind.
      if (name.includes("no set")) expect(await filesystem.exists(IOS_ROOT), name).toBe(false);
    }
  });

  it.each([
    ["no other setting", {}, undefined],
    ["a drivers.ios.deviceRoot", { deviceRoot: "/Volumes/sims" }, undefined],
    ["ios.sandbox enabled", {}, { enabled: true }],
  ] as const)(
    "offers a cleanup driver over the sets of default when the driver refuses under deviceSet simlock for what a switch left in Xcode's set or in the sources set, and cleanup lists without deleting, proves the sources set, and deletes only currently owned simulators, with %s",
    async (_name, iosSettings, sandbox) => {
      const xcodeDevices = join(homedir(), "Library", "Developer", "CoreSimulator", "Devices");
      const marked = "00000000-0000-0000-0000-000000000002";
      const blocked = "00000000-0000-0000-0000-000000000005";
      const unmarked = "00000000-0000-0000-0000-000000000003";
      const foreign = "00000000-0000-0000-0000-000000000004";
      const filesystem = new MemoryFilesystem();
      const plantMark = async (udid: string, owner: string) => {
        await filesystem.mkdirp(join(xcodeDevices, udid));
        await filesystem.writeFileAtomic(
          join(xcodeDevices, udid, "simlock-mark.json"),
          JSON.stringify({ instanceId: owner, token: "t", udid }),
        );
      };
      await plantMark(marked, INSTANCE_ID);
      await plantMark(blocked, INSTANCE_ID);
      await plantMark(foreign, "someone-else");
      await filesystem.mkdirp(join(xcodeDevices, unmarked));
      const seed = "00000000-0000-0000-0000-0000000000aa";
      const sourcesSet = join(SIMLOCK_HOME, "devices", "ios-sources");
      await filesystem.mkdirp(join(sourcesSet, seed));
      const database = plantReadySeed(await memorySourceDatabase(), {
        setPath: sourcesSet,
        deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
        udid: seed,
      });
      const wrongSet = "00000000-0000-0000-0000-0000000000bb";
      const changed = "00000000-0000-0000-0000-0000000000cc";
      const ownedThrowaway = "00000000-0000-0000-0000-0000000000dd";
      const interruptedUdid = "00000000-0000-0000-0000-0000000000ee";
      const mismatchedThrowaway = "00000000-0000-0000-0000-0000000000ff";
      const baselineUdid = "00000000-0000-0000-0000-0000000000ab";
      for (const udid of [changed, mismatchedThrowaway, ownedThrowaway]) {
        await plantMark(udid, INSTANCE_ID);
      }
      for (const udid of [wrongSet, interruptedUdid, baselineUdid]) {
        await filesystem.mkdirp(join(sourcesSet, udid));
      }
      const sourceSpec = {
        deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
      };
      const otherSources = join(SIMLOCK_HOME, "other-sources");
      const interrupted = [unmarked, foreign, changed, ownedThrowaway, mismatchedThrowaway];
      for (const throwawayUdid of interrupted) {
        plantSource(database, {
          ...sourceSpec,
          maker: throwawayUdid,
          setPath: throwawayUdid === mismatchedThrowaway ? otherSources : sourcesSet,
          state: "making",
          throwawayUdid,
          ...(throwawayUdid === ownedThrowaway ? { udid: interruptedUdid } : {}),
        });
      }
      for (const [udid, setPath] of [
        [wrongSet, otherSources],
        [baselineUdid, sourcesSet],
      ] as const) {
        plantSource(database, { ...sourceSpec, kind: "baseline", udid, setPath });
      }
      const readFile = filesystem.readFile.bind(filesystem);
      const changedMarks = new Map<string, string>();
      vi.spyOn(filesystem, "readFile").mockImplementation(
        async (path) => changedMarks.get(path) ?? readFile(path),
      );
      const changeMark = (udid: string) => {
        changedMarks.set(
          join(xcodeDevices, udid, "simlock-mark.json"),
          JSON.stringify({ instanceId: "someone-else", token: "changed", udid }),
        );
      };
      const listing = JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [marked, unmarked, foreign, blocked].map(
            (udid) => ({
              name: `sim-${udid}`,
              state: "Shutdown",
              udid,
            }),
          ),
        },
      });
      const sandboxChecks = await passedSandboxChecks(filesystem, sandbox !== undefined);
      const processRunner = new ScriptedProcessRunner([
        ...sandboxChecks,
        {
          match: { command: "xcrun", args: ["simctl", "list", "-j", "devices"] },
          result: { code: 0, stderr: "", stdout: listing },
        },
        {
          match: { command: "xcrun", args: ["simctl", "shutdown", marked] },
          result: { code: 0, stderr: "", stdout: "" },
        },
        {
          match: { command: "xcrun", args: ["simctl", "delete", marked] },
          result: { code: 0, stderr: "", stdout: "" },
        },
        {
          match: { command: "defaults", args: ["export", "com.apple.dt.Devices", /\.plist$/] },
          result: { code: 1, stderr: "", stdout: "" },
        },
        {
          match: { command: "xcrun", args: ["simctl", "list", "-j", "devicetypes", "runtimes"] },
          result: {
            code: 0,
            stderr: "",
            stdout: readFileSync(
              new URL("../drivers/ios/fixtures/simctl-list.json", import.meta.url),
              "utf8",
            ),
          },
        },
        {
          match: { command: "xcrun", args: ["simctl", "shutdown", changed] },
          onSpawn: () => {
            changeMark(changed);
          },
        },
        ...["shutdown", "delete"].map((verb) => ({
          match: { command: "xcrun", args: ["simctl", "--set", sourcesSet, verb, interruptedUdid] },
        })),
        ...["shutdown", "delete"].map((verb) => ({
          match: { command: "xcrun", args: ["simctl", verb, ownedThrowaway] },
        })),
        {
          match: { command: "defaults", args: ["export", "com.apple.dt.Devices", /\.plist$/] },
          result: { code: 1, stderr: "", stdout: "" },
        },
        ...[seed, baselineUdid].flatMap((udid) =>
          ["shutdown", "delete"].map((verb) => ({
            match: { command: "xcrun", args: ["simctl", "--set", sourcesSet, verb, udid] },
          })),
        ),
        {
          match: { command: "xcrun", args: ["simctl", "shutdown", blocked] },
          onSpawn: () => {
            changeMark(blocked);
          },
        },
        { match: { command: "xcrun", args: ["simctl", "delete", blocked] } },
        { match: { command: "defaults", args: ["export", "com.apple.dt.Devices", /\.plist$/] } },
      ]);

      const sink = new MemoryLogSink();
      const { cleanupDrivers, rejections } = await discoverIos({
        database,
        sink,
        driversConfig: { ios: { deviceSet: "simlock", ...iosSettings } },
        filesystem,
        processRunner,
        iosConfig: {
          ...iosDriverConfig.defaults,
          sandbox: { ...iosDriverConfig.defaults.sandbox, ...sandbox },
        },
      });

      expect(rejections.find((rejection) => rejection.platform === "ios")?.reason).toBe(
        "device-set-changed",
      );
      expect(cleanupDrivers).toHaveLength(1);
      const [cleanup] = cleanupDrivers;
      assert(cleanup !== undefined);
      const { devices } = await cleanup.listManaged();
      expect(devices.map((device) => device.deviceId)).toEqual([marked, blocked]);
      const [owned, changesDuringShutdown] = devices;
      assert(owned !== undefined);
      await cleanup.revalidateRoot(owned);
      await cleanup.destroy({ ...owned, physical: false });
      const simulatorActions = () =>
        processRunner.calls
          .filter((call) => call.args.includes("delete") || call.args.includes("shutdown"))
          .map((call) => call.args);
      const initialActions = [
        ["simctl", "shutdown", marked],
        ["simctl", "delete", marked],
      ];
      const idOf = (udid: string) => `planted-${udid}-${sourceSpec.runtimeId}`;
      await expect(cleanup.destroySource(idOf(seed))).rejects.toThrow("marker");
      assert(cleanup.cleanupInterruptedSources !== undefined);
      await cleanup.cleanupInterruptedSources();
      expect(simulatorActions()).toEqual(initialActions);
      expect(await filesystem.exists(join(sourcesSet, OWNED_ROOT_MARKER_FILE))).toBe(false);

      await filesystem.rm(sourcesSet);
      await expect(cleanup.destroySource(idOf(seed))).rejects.toThrow("it does not exist");
      expect(await filesystem.exists(sourcesSet)).toBe(false);
      await filesystem.mkdirp(sourcesSet);
      const markSourcesSet = (instanceId: string) =>
        filesystem.writeFileAtomic(
          join(sourcesSet, OWNED_ROOT_MARKER_FILE),
          JSON.stringify({ owner: "simlock", instanceId, platform: "ios", schemaVersion: 1 }),
        );
      await markSourcesSet("someone-else");
      await expect(cleanup.destroySource(idOf(seed))).rejects.toThrow(
        "belongs to Simlock instance",
      );
      await markSourcesSet(INSTANCE_ID);
      const sources = await cleanup.listSources().finally(() => {
        expect(simulatorActions()).toEqual(initialActions);
      });
      expect(sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: idOf(seed), kind: "seed" }),
          expect.objectContaining({ id: idOf(baselineUdid), kind: "baseline" }),
        ]),
      );
      await expect(cleanup.destroySource(idOf(wrongSet))).rejects.toThrow("different sources set");
      await cleanup.cleanupInterruptedSources();
      const interruptedActions = [
        ...initialActions,
        ["simctl", "shutdown", changed],
        ["simctl", "--set", sourcesSet, "shutdown", interruptedUdid],
        ["simctl", "--set", sourcesSet, "delete", interruptedUdid],
        ["simctl", "shutdown", ownedThrowaway],
        ["simctl", "delete", ownedThrowaway],
      ];
      expect(simulatorActions()).toEqual(interruptedActions);

      await cleanup.destroySource(idOf(seed));
      await cleanup.destroySource(idOf(baselineUdid));
      // why: a nuke stopped between the source's row and the baseline's asks for the same source again.
      await cleanup.destroySource(idOf(baselineUdid));
      const rowless = "00000000-0000-0000-0000-0000000000ac";
      await filesystem.mkdirp(join(sourcesSet, rowless));
      await expect(cleanup.destroySource(rowless)).rejects.toThrow("keeps no source");
      expect(simulatorActions()).toEqual([
        ...interruptedActions,
        ["simctl", "--set", sourcesSet, "shutdown", seed],
        ["simctl", "--set", sourcesSet, "delete", seed],
        ["simctl", "--set", sourcesSet, "shutdown", baselineUdid],
        ["simctl", "--set", sourcesSet, "delete", baselineUdid],
      ]);
      expect(database.prepare("SELECT udid, throwaway_udid FROM ios_source_data").all()).toEqual(
        expect.arrayContaining([
          { udid: wrongSet, throwaway_udid: null },
          ...[unmarked, foreign, changed, mismatchedThrowaway].map((udid) => ({
            udid: null,
            throwaway_udid: udid,
          })),
        ]),
      );
      expect(
        database.prepare("SELECT udid, throwaway_udid FROM ios_source_data").all(),
      ).toHaveLength(5);
      expect(sink.records.map((record) => record.message)).toEqual(
        expect.arrayContaining(
          [unmarked, foreign, changed, mismatchedThrowaway].map((udid) =>
            expect.stringContaining(idOf(udid)),
          ),
        ),
      );
      assert(changesDuringShutdown !== undefined);
      await cleanup.revalidateRoot(changesDuringShutdown);
      await expect(cleanup.destroy({ ...changesDuringShutdown, physical: false })).rejects.toThrow(
        "its durable mark does not name this instance",
      );
      expect(simulatorActions()).not.toContainEqual(["simctl", "delete", blocked]);
    },
  );

  it.each([
    ["Xcode's set", "xcode"],
    ["the sources set of default", "sources"],
  ] as const)(
    "offers a cleanup driver when only %s holds what a switch to simlock left",
    async (_name, where) => {
      const filesystem = new MemoryFilesystem();
      const udid = "00000000-0000-0000-0000-000000000002";
      if (where === "xcode") {
        const folder = join(homedir(), "Library", "Developer", "CoreSimulator", "Devices", udid);
        await filesystem.mkdirp(folder);
        await filesystem.writeFileAtomic(
          join(folder, "simlock-mark.json"),
          JSON.stringify({ instanceId: INSTANCE_ID, token: "t", udid }),
        );
      } else {
        await filesystem.mkdirp(join(SIMLOCK_HOME, "devices", "ios-sources", udid));
      }

      const { cleanupDrivers, rejections } = await discoverIos({
        driversConfig: { ios: { deviceSet: "simlock" } },
        filesystem,
      });

      expect(rejections.find((rejection) => rejection.platform === "ios")?.reason).toBe(
        "device-set-changed",
      );
      expect(cleanupDrivers.map((driver) => driver.platform)).toEqual(["ios"]);
    },
  );

  it("the cleanup driver over Simlock's own set deletes a recorded seed only while the root is this instance's and its sources set is a real directory, and creates neither", async () => {
    const seed = "00000000-0000-0000-0000-0000000000aa";
    const sourcesSet = join(IOS_ROOT, "sources");
    const markerPath = join(IOS_ROOT, OWNED_ROOT_MARKER_FILE);
    const marker = (instanceId: string) =>
      JSON.stringify({ instanceId, owner: "simlock", platform: "ios", schemaVersion: 1 });
    const filesystem = new MemoryFilesystem();
    const plantRoot = async () => {
      await filesystem.mkdirp(IOS_ROOT);
      await filesystem.writeFileAtomic(markerPath, marker(INSTANCE_ID));
    };
    await plantRoot();
    const spec = {
      deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
      runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
    };
    const processRunner = new ScriptedProcessRunner(
      ["shutdown", "delete"].map((verb) => ({
        match: { command: "xcrun", args: ["simctl", "--set", sourcesSet, verb, seed] },
      })),
    );
    const { cleanupDrivers } = await discoverIos({
      database: plantReadySeed(await memorySourceDatabase(), {
        ...spec,
        setPath: sourcesSet,
        udid: seed,
      }),
      filesystem,
      iosConfig: {
        ...iosDriverConfig.defaults,
        simulator: { ...iosDriverConfig.defaults.simulator, headless: false },
      },
      processRunner,
    });
    const [cleanup] = cleanupDrivers;
    assert(cleanup !== undefined);
    const destroy = () => cleanup.destroySource(`planted-${seed}-${spec.runtimeId}`);

    await filesystem.rm(IOS_ROOT);
    await expect(destroy()).rejects.toThrow("it does not exist");
    expect(await filesystem.exists(IOS_ROOT)).toBe(false);

    await plantRoot();
    await expect(destroy(), "this instance's root with no sources set").rejects.toThrow();
    expect(await filesystem.exists(sourcesSet)).toBe(false);

    await filesystem.writeFileAtomic(markerPath, marker("someone-else"));
    await expect(destroy()).rejects.toThrow("belongs to Simlock instance");

    await filesystem.writeFileAtomic(markerPath, marker(INSTANCE_ID));
    await filesystem.mkdirp(join(SIMLOCK_HOME, "elsewhere"));
    await filesystem.symlink(join(SIMLOCK_HOME, "elsewhere"), sourcesSet);
    await expect(destroy()).rejects.toThrow("expected a directory");
    expect(processRunner.calls).toEqual([]);

    await filesystem.rm(sourcesSet);
    await filesystem.mkdirp(sourcesSet);
    await destroy();
    expect(processRunner.calls.map((call) => call.args[3])).toEqual(["shutdown", "delete"]);
  });

  it("doctor.run puts exactly one period between an iOS refusal and the restart advice, whether the refusal ends with a period or not", async () => {
    const udid = "00000000-0000-0000-0000-000000000001";
    const withFolder = async (folder: string, mark?: string) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(folder);
      if (mark !== undefined) {
        await filesystem.writeFileAtomic(join(folder, "simlock-mark.json"), mark);
      }
      return filesystem;
    };
    const cases: readonly [string, MemoryFilesystem, Parameters<typeof discoverIos>[0], string][] =
      [
        [
          "headless false under deviceSet simlock (ends with a period)",
          new MemoryFilesystem(),
          {
            iosConfig: {
              ...iosDriverConfig.defaults,
              simulator: { audio: true, createTimeoutMs: 30_000, headless: false },
            },
          },
          "or ios.simulator.headless to true. Driver discovery runs once, at daemon startup",
        ],
        [
          "deviceRoot set under deviceSet default (ends with a period)",
          new MemoryFilesystem(),
          { driversConfig: { ios: { deviceRoot: CUSTOM_IOS_ROOT, deviceSet: "default" } } },
          "Remove one of them. Driver discovery runs once, at daemon startup",
        ],
        [
          "a simulator left in Simlock's own set under deviceSet default (ends with a period)",
          await withFolder(join(IOS_ROOT, udid)),
          { driversConfig: { ios: { deviceSet: "default" } } },
          `\`xcrun simctl --set ${join(SIMLOCK_HOME, "devices", "ios", "sources")} delete <udid>\`. Driver discovery runs once, at daemon startup`,
        ],
        [
          "a seed left in the sources set of default under deviceSet simlock (ends with a period)",
          await withFolder(join(SIMLOCK_HOME, "devices", "ios-sources", udid)),
          {},
          "so Simlock drops its record of them, then restart the daemon again. Driver discovery runs once, at daemon startup",
        ],
        [
          "a simulator of this instance left in Xcode's set under deviceSet simlock (ends with a period)",
          await withFolder(
            join(homedir(), "Library", "Developer", "CoreSimulator", "Devices", udid),
            JSON.stringify({ instanceId: INSTANCE_ID, token: "t", udid }),
          ),
          {},
          "`xcrun simctl delete <udid>`. Driver discovery runs once, at daemon startup",
        ],
        [
          "a deviceSet that is neither simlock nor default (ends with no stop)",
          new MemoryFilesystem(),
          { driversConfig: { ios: { deviceSet: "bogus" } } },
          'but it is "bogus". Driver discovery runs once, at daemon startup',
        ],
      ];

    for (const [name, filesystem, overrides, junction] of cases) {
      const { rejections } = await discoverIos({ ...overrides, filesystem });
      const { dispatcher } = await buildDispatcher({ driverRejections: rejections });

      const report = (await dispatcher.dispatch("doctor.run", {}, session({ role: "admin" }))) as {
        findings: { kind: string; detail?: string }[];
      };

      const details = report.findings
        .filter((finding) => finding.kind === "driver-unavailable")
        .map((finding) => finding.detail);
      expect(details, name).toHaveLength(1);
      expect(details[0], name).toMatch(/^Refusing the ios device set: /);
      expect(details[0], name).toContain(junction);
    }
  });

  it("still fails startup when the iOS driver fails for a reason that is not a refusal", async () => {
    // why: Anything that is not an `OwnedRootError` is a bug rather than a fail-closed
    // decision, and swallowing it would hide it behind a silently missing platform.
    await expect(
      discoverIos({
        idGenerator: {
          generate: () => {
            throw new Error("entropy exhausted");
          },
        },
      }),
    ).rejects.toThrow("entropy exhausted");
  });
});

describe("discoverDrivers on a host with an Android SDK", () => {
  const previousAndroidHome = process.env.ANDROID_HOME;

  afterEach(() => {
    if (previousAndroidHome === undefined) {
      delete process.env.ANDROID_HOME;
    } else {
      process.env.ANDROID_HOME = previousAndroidHome;
    }
  });

  it("keeps the daemon up when Simlock's adb port is occupied, reporting the platform instead", async () => {
    const filesystem = await androidSdk();

    const { drivers, rejections } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]));

    expect(drivers.some((driver) => driver.platform === "android")).toBe(false);
    // why: The payload is a wire contract `simlock events --json` publishes for
    // `driver.adb-server-rejected`, so a renamed key has to fail here.
    expect(rejections[0]).toMatchObject({
      event: "driver.adb-server-rejected",
      passthroughTools: ["adb"],
      payload: { port: 5038, reason: "occupied" },
      platform: "android",
      reason: "occupied",
    });
  });

  it("starts the Android driver on its own root once its adb server is established", async () => {
    const filesystem = await androidSdk();
    const probe = new FakeTcpProbe([5038]);
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );

    const { drivers, rejections } = await discoverAndroid(filesystem, probe, [4242]);

    expect(rejections).toEqual([]);
    expect(drivers.find((driver) => driver.platform === "android")?.deviceRoot).toBe(ANDROID_ROOT);
  });

  it("starts the Android platform driver with each listed backend in list order, reports one that cannot start as one driver.backend-rejected payload, and serves the phones whatever the list holds", async () => {
    const down = new BackendRejectedError("engine-unreachable", "the engine does not answer");
    const factories = [
      fakeBackendFactory("fake"),
      fakeBackendFactory("down", { rejectWith: down }),
      ...androidBackendFactories,
    ];
    const start = async (
      overrides: Parameters<typeof discoverAndroid>[3],
      without: readonly (keyof typeof binaries)[] = [],
      adbOnPath = false,
    ) => {
      const filesystem = await androidSdk(without);
      await filesystem.mkdirp(SIMLOCK_HOME);
      await filesystem.writeFileAtomic(
        join(SIMLOCK_HOME, "adb-server.json"),
        JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
      );
      const previousPath = process.env.PATH;
      if (adbOnPath) {
        await filesystem.mkdirp("/opt/tools");
        await filesystem.writeFileAtomic(
          withWindowsExtension("/opt/tools/adb", process.platform, ".exe"),
          "binary",
        );
        process.env.PATH = ["/usr/bin", "/opt/tools"].join(delimiter);
      }
      try {
        const found = await discoverAndroid(
          filesystem,
          new FakeTcpProbe([5038]),
          [4242],
          overrides,
        );
        const driver = found.drivers.find((candidate) => candidate.platform === "android");
        return { driver, rejected: found.backendRejections.map((rejection) => rejection.payload) };
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    };
    const cases = [
      ["unset", {}, ["avd"], []],
      ["true", { androidVirtualDevices: true }, ["avd"], []],
      ["avd listed", { androidVirtualDevices: ["avd"] }, ["avd"], []],
      ["false", { androidVirtualDevices: false }, [], []],
      ["two in order", { androidVirtualDevices: ["fake", "avd"] }, ["fake", "avd"], []],
      ["order reversed", { androidVirtualDevices: ["avd", "fake"] }, ["avd", "fake"], []],
      [
        "one cannot start",
        { androidVirtualDevices: ["down", "fake"] },
        ["fake"],
        [
          {
            backend: "down",
            message: "the engine does not answer",
            platform: "android",
            reason: "engine-unreachable",
          },
        ],
      ],
    ] as const;

    for (const [name, overrides, running, rejected] of cases) {
      const found = await start({ ...overrides, androidBackendFactories: factories });
      expect(backendsOf(found.driver), name).toEqual(running);
      expect(found.driver?.deviceRoot, name).toBe(ANDROID_ROOT);
      expect(found.rejected, name).toEqual(rejected);
      for (const id of running) {
        expect(found.driver!.backendTakesImageTags!(id), `${name}: ${id} takes image tags`).toBe(
          id === "avd",
        );
      }
      expect((await found.driver!.listManaged()).unreadableBackends, name).toEqual(
        expect.arrayContaining(rejected.map((rejection) => rejection.backend)),
      );
    }

    const boom = { id: "boom", start: async () => Promise.reject(new Error("engine bug")) };
    await expect(
      start({ androidBackendFactories: [boom], androidVirtualDevices: ["boom"] }),
      "a failure that is no rejection",
    ).rejects.toThrow("engine bug");
    await expect(
      start({ androidBackendFactories: factories, androidVirtualDevices: ["nope"] }),
      "an id no backend is registered under",
    ).rejects.toThrow('No Android backend is registered as "nope"');

    const incomplete = await start({ androidVirtualDevices: ["avd"] }, ["emulator"]);
    expect(incomplete.driver?.deviceRoot).toBe(ANDROID_ROOT);
    expect(backendsOf(incomplete.driver)).toEqual([]);
    expect(incomplete.rejected).toEqual([
      expect.objectContaining({ backend: "avd", platform: "android", reason: "sdk-incomplete" }),
    ]);

    expect((await start({}, ["adb"])).driver).toBeUndefined();

    const partialSdk = await start({ androidVirtualDevices: ["avd"] }, ["adb"], true);
    expect(partialSdk.driver?.deviceRoot, "adb on PATH, none under the SDK").toBe(ANDROID_ROOT);
    expect(backendsOf(partialSdk.driver)).toEqual([]);
    expect(partialSdk.rejected).toEqual([expect.objectContaining({ reason: "sdk-incomplete" })]);

    const noSdk = await start(
      { androidVirtualDevices: ["avd"] },
      Object.keys(binaries) as (keyof typeof binaries)[],
      true,
    );
    expect(noSdk.driver?.deviceRoot, "adb on PATH, no SDK directory at all").toBe(ANDROID_ROOT);
  });

  it("hands core an Android driver that settles seeds early when its avd backend runs, wherever that is listed, and that leaves settlesSeedsEarly unset when Redroid runs alone, beside a drained avd too, or no backend runs", async () => {
    const start = async (listed: readonly string[], recorded: readonly string[] = []) => {
      const filesystem = await androidSdk();
      await filesystem.mkdirp(SIMLOCK_HOME);
      await filesystem.writeFileAtomic(
        join(SIMLOCK_HOME, "adb-server.json"),
        JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
      );
      const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
        androidBackendFactories: [
          ...androidBackendFactories.filter((factory) => factory.id === "avd"),
          fakeBackendFactory("redroid"),
        ],
        androidVirtualDevices: listed,
        recordedBackends: new Map([["android", recorded]]),
      });
      const driver = drivers.find((candidate) => candidate.platform === "android");
      return {
        drained: drainedOf(driver),
        early: driver?.settlesSeedsEarly,
        running: backendsOf(driver),
      };
    };

    expect({
      avd: await start(["avd"]),
      "avd after redroid": await start(["redroid", "avd"]),
      none: await start([]),
      "redroid alone": await start(["redroid"]),
      "redroid, avd drained": await start(["redroid"], ["avd"]),
    }).toEqual({
      avd: { drained: [], early: true, running: ["avd"] },
      "avd after redroid": { drained: [], early: true, running: ["redroid", "avd"] },
      none: { drained: [], early: undefined, running: [] },
      "redroid alone": { drained: [], early: undefined, running: ["redroid"] },
      "redroid, avd drained": { drained: ["avd"], early: undefined, running: ["redroid"] },
    });
  });

  it("loads a backend taken off the list while records name it as drained: it serves the verbs of the devices it made but provisions none, is in no catalog, and one whose engine is down is unreadable, refuses a baseline save from its factory, is never rejected, and tells the start sink when its engine answers", async () => {
    const started = new Map<string, FakeDriver>();
    const gone = new BackendRejectedError("engine-unreachable", "the engine does not answer");
    const factories = [
      fakeBackendFactory("fake", { models: ["Pixel 8"], started }),
      fakeBackendFactory("old", { models: ["Old Phone"], started }),
      fakeBackendFactory("down", { rejectWith: gone }),
    ];
    let engineAnswers = false;
    const engineLike = (id: string): AndroidBackendFactory => {
      const factory = fakeBackendFactory(id);
      return {
        ...factory,
        saveRefusal: `${id} cannot be saved`,
        start: async (phones) => {
          if (!engineAnswers) throw gone;
          return factory.start(phones);
        },
      };
    };
    const start = async (
      listed: readonly string[],
      recorded: readonly string[],
      without: readonly (keyof typeof binaries)[] = [],
      factoriesToStart: readonly AndroidBackendFactory[] = factories,
    ) => {
      const filesystem = await androidSdk(without);
      await filesystem.mkdirp(SIMLOCK_HOME);
      await filesystem.writeFileAtomic(
        join(SIMLOCK_HOME, "adb-server.json"),
        JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
      );
      const clock = new FakeClock();
      const resumed: string[] = [];
      const sink = createBackendStartSink();
      sink.bind((platform, backend) => resumed.push(`${platform}:${backend}`));
      const found = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
        androidBackendFactories: factoriesToStart,
        androidVirtualDevices: listed,
        backendStartSink: sink,
        clock,
        recordedBackends: new Map([["android", recorded]]),
      });
      const driver = found.drivers.find((candidate) => candidate.platform === "android");
      if (driver === undefined) throw new Error("no Android platform driver");
      return { clock, driver, rejected: found.backendRejections, resumed };
    };

    const withOld = await start(["fake"], ["fake", "old", "down"]);
    expect(drainedOf(withOld.driver)).toEqual(["old", "down"]);
    expect(backendsOf(withOld.driver)).toEqual(["fake"]);
    expect(withOld.rejected).toEqual([]);
    expect([...started.keys()].sort()).toEqual(["fake", "old"]);

    const old = started.get("old")!;
    const device = await old.provision(
      await old.resolveSpec({ model: "Old Phone", platform: "android" }),
    );
    const owned = { ...device, backend: "old", physical: false } as const;
    await withOld.driver.shutdown(owned);
    await withOld.driver.destroy(owned);
    expect(old.calls.map((call) => call.operation)).toEqual([
      "resolveSpec",
      "provision",
      "shutdown",
      "destroy",
    ]);
    await expect(
      withOld.driver.provision(await old.resolveSpec({ model: "Old Phone", platform: "android" })),
    ).rejects.toBeInstanceOf(BackendNotRunningError);
    expect((await withOld.driver.listCatalog()).models).toEqual(["Pixel 8"]);
    expect((await withOld.driver.listManaged()).unreadableBackends).toEqual(["down"]);

    const ghost = await start(["fake"], ["ghost"]);
    expect(drainedOf(ghost.driver), "a recorded id no backend is registered under").toEqual([
      "ghost",
    ]);
    expect((await ghost.driver.listManaged()).unreadableBackends).toEqual(["ghost"]);

    const rejectedAndRecorded = await start(["down"], ["down"]);
    expect(drainedOf(rejectedAndRecorded.driver), "a listed backend that did not start").toEqual(
      [],
    );
    expect(rejectedAndRecorded.rejected).toHaveLength(1);

    const emulatorless = await start(
      ["fake"],
      ["avd"],
      ["emulator"],
      [...factories, ...androidBackendFactories],
    );
    expect(drainedOf(emulatorless.driver), "an emulator drained loads with no emulator").toEqual([
      "avd",
    ]);
    const stranded = {
      address: "",
      backend: "avd",
      deviceId: "x",
      driverData: {},
      physical: false,
    } as const;
    expect(
      await emulatorless.driver.destroy(stranded).then(
        () => undefined,
        (error: unknown) => error,
      ),
      "the drained emulator takes the verb and reads the device's own data",
    ).toMatchObject({ message: "Android device x has invalid driver data" });

    const brokenOnLoad = {
      id: "broken",
      start: async () => Promise.reject(new Error("engine bug")),
    };
    await expect(start(["fake"], ["broken"], [], [...factories, brokenOnLoad])).rejects.toThrow(
      "engine bug",
    );

    started.clear();
    const unrecorded = await start(["fake"], ["fake"]);
    expect(drainedOf(unrecorded.driver)).toEqual([]);
    expect([...started.keys()]).toEqual(["fake"]);

    const late = await start(
      ["listed"],
      ["listed", "old"],
      [],
      [engineLike("listed"), engineLike("old")],
    );
    const deviceOf = (backend: string) =>
      ({ address: "", backend, deviceId: "x", driverData: {}, physical: false }) as const;
    if (late.driver.saveRefusal === undefined)
      throw new Error("the platform driver refuses no save");
    expect(drainedOf(late.driver)).toEqual(["old"]);
    expect(late.driver.saveRefusal(deviceOf("listed")), "a listed backend not running").toBe(
      "listed cannot be saved",
    );
    expect(late.driver.saveRefusal(deviceOf("old")), "a drained backend not running").toBe(
      "old cannot be saved",
    );
    engineAnswers = true;
    await advanceUntil(late.clock, () => late.resumed.length >= 2, {
      stepMs: 30_000,
      withinMs: 30_000,
    });
    expect(late.resumed.sort()).toEqual(["android:listed", "android:old"]);
    expect((await late.driver.listManaged()).unreadableBackends).toEqual([]);
  });

  it.each([
    {
      platform: "ios",
      root: IOS_ROOT,
      discover: async (filesystem: MemoryFilesystem) => {
        await discoverIos({ filesystem });
      },
    },
    {
      platform: "android",
      root: ANDROID_ROOT,
      discover: async (filesystem: MemoryFilesystem) => {
        await filesystem.mkdirp(SIMLOCK_HOME);
        await filesystem.writeFileAtomic(
          join(SIMLOCK_HOME, "adb-server.json"),
          JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
        );
        await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242]);
      },
    },
  ])(
    "names the daemon's pid in the staging directory of the $platform root it creates",
    async ({ platform, root, discover }) => {
      const filesystem = platform === "android" ? await androidSdk() : new MemoryFilesystem();
      const rename = vi.spyOn(filesystem, "rename");

      await discover(filesystem);

      expect(rename).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`[\\\\/]devices[\\\\/]\\.${platform}\\.${process.pid}\\.[^\\\\/]+\\.staging$`),
        ),
        root,
      );
    },
  );

  it("launches the discovered Android driver's emulators with the android.emulator options it was handed", async () => {
    const filesystem = await androidSdk();
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const processRunner = new ScriptedProcessRunner([
      {
        match: { args: ["devices"], command: binaries.adb },
        result: { code: 0, stderr: "", stdout: "List of devices attached\n" },
      },
      {
        match: { args: ["-help"], command: binaries.emulator },
        result: { code: 0, stderr: "", stdout: "  -crash-report-mode <mode>  crash reporting\n" },
      },
    ]);

    const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
      androidConfig: {
        ...androidDriverConfig.defaults,
        emulator: { audio: true, bootAnimation: true, gpu: "host", headless: true },
      },
      processRunner,
    });
    const android = drivers.find((driver) => driver.platform === "android");
    // why: the emulator's log is written into the AVD's folder.
    await filesystem.mkdirp(join(SIMLOCK_HOME, "devices", "android", "simlock_one.avd"));
    await expect(
      android?.makeReady(
        {
          physical: false,
          address: "emulator-5586",
          deviceId: "simlock_one",
          driverData: {
            avdName: "simlock_one",
            configHash: "",
            port: 5586,
            serial: "emulator-5586",
          },
        },
        { mode: "full", purpose: "prepare" },
      ),
    ).rejects.toThrow(/Unexpected process invocation/);

    expect(processRunner.calls.map((call) => call.args)).toEqual([
      ["devices"],
      ["-help"],
      [
        "-avd",
        "simlock_one",
        "-port",
        "5586",
        "-no-snapshot-save",
        "-grpc",
        "8586",
        "-grpc-use-token",
        "-crash-report-mode",
        "never",
        "-feature",
        "-WiFiPacketStream",
        "-no-window",
        "-gpu",
        "host",
        "-wipe-data",
        "-no-snapshot-load",
      ],
    ]);
  });

  it("hands the Android driver the worker's default image tag, which its advisories check against the installed images", async () => {
    const filesystem = await androidSdk();
    await installedImage(filesystem, "/android-sdk/system-images/android-35/google_apis/arm64-v8a");
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );

    const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
      androidDefaultImageTag: "gogle_apis",
      processRunner: new ScriptedProcessRunner([]),
    });
    const advisories = await drivers
      .find((driver) => driver.platform === "android")
      ?.advisories?.();

    expect(advisories?.map((advisory) => advisory.code)).toContain(
      "default-image-tag-not-installed",
    );
  });

  it.each([
    { abi: "x86_64", hostArch: "x64" },
    { abi: "arm64-v8a", hostArch: "arm64" },
  ] as const)(
    "hands the Android driver the ABI of the host architecture it was given: $hostArch -> $abi",
    async ({ abi, hostArch }) => {
      const filesystem = await androidSdk();
      await filesystem.mkdirp(SIMLOCK_HOME);
      await filesystem.writeFileAtomic(
        join(SIMLOCK_HOME, "adb-server.json"),
        JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
      );
      // why: nothing is scripted: the install is refused once its argv is recorded.
      const processRunner = new ScriptedProcessRunner([]);

      const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
        hostArch,
        processRunner,
      });
      await drivers
        .find((driver) => driver.platform === "android")
        ?.installComponent("35", {
          onProgress: () => undefined,
          signal: new AbortController().signal,
        })
        .catch(() => undefined);

      expect(processRunner.calls.flatMap((call) => call.args)).toContain(
        `system-images;android-35;google_apis;${abi}`,
      );
    },
  );

  it("logs a warning when the Android driver reports that devices.xml could not be read", async () => {
    const filesystem = await androidSdk();
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const previousUserHome = process.env.ANDROID_USER_HOME;
    process.env.ANDROID_USER_HOME = "/android-user";
    try {
      await filesystem.mkdirp("/android-user");
      await filesystem.writeFileAtomic("/android-user/devices.xml", "not xml at all {{{");
      const sink = new MemoryLogSink();
      const processRunner = new ScriptedProcessRunner([
        {
          match: {
            args: ["list", "device"],
            command: binaries.avdmanager,
          },
          result: { code: 0, stderr: "", stdout: "Available devices:\n" },
        },
      ]);

      const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
        logger: new JsonLinesLogger({ clock: new FakeClock(), level: "debug", sink }),
        processRunner,
      });
      await drivers.find((driver) => driver.platform === "android")?.listCatalog();

      expect(sink.records.filter((record) => record.level === "warn")).toContainEqual(
        expect.objectContaining({
          fields: expect.objectContaining({ path: "/android-user/devices.xml" }),
          message: "Android device profile source could not be read",
        }),
      );
    } finally {
      if (previousUserHome === undefined) {
        delete process.env.ANDROID_USER_HOME;
      } else {
        process.env.ANDROID_USER_HOME = previousUserHome;
      }
    }
  });

  it("logs a warning, with the registry's device id or else driverDeviceId, and how long the boot took, when a snapshot boot fell back to a cold boot", async () => {
    const clock = new FakeClock();
    const registry = await loadTestRegistry({
      clock,
      eventBus: new EventBus(clock),
      idGenerator: { generate: () => "avd" },
    });
    await registry.registerDevice({
      driverData: { fakeDeviceId: "simlock_one" },
      driverDeviceId: "simlock_one",
      provisionDuration: 0,
      spec: { physical: false, model: "Pixel 8", osVersion: "35", platform: "android" },
    });

    const logged = (driverId: string) => {
      const sink = new MemoryLogSink();
      logAndroidDiagnostic(
        new JsonLinesLogger({ clock: new FakeClock(), level: "debug", sink }),
        { deviceId: driverId, kind: "snapshot-cold-boot", readyAfterMs: 30_000 },
        registry,
      );
      return sink.records;
    };

    expect(logged("simlock_one")).toEqual([
      expect.objectContaining({
        fields: { deviceId: "dev_avd", readyAfterMs: 30_000 },
        level: "warn",
      }),
    ]);
    expect(logged("simlock_two")).toEqual([
      expect.objectContaining({
        fields: { driverDeviceId: "simlock_two", readyAfterMs: 30_000 },
        level: "warn",
      }),
    ]);
  });

  it("logs a host GPU check: usable at info with the adapter, not usable as a warning with the reason, and the emulator's log lines after a boot that exited or hung", async () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), level: "debug", sink });
    const emulatorVersion = "Android emulator version 36.5.11.0";
    const registry = await emptyRegistry();

    logAndroidDiagnostic(
      logger,
      {
        detail: "Apple M3 Pro",
        emulatorVersion,
        kind: "host-gpu-checked",
        usable: true,
      },
      registry,
    );
    logAndroidDiagnostic(
      logger,
      {
        detail: "the emulator chose swangle",
        emulatorVersion,
        kind: "host-gpu-checked",
        usable: false,
      },
      registry,
    );
    logAndroidDiagnostic(
      logger,
      {
        detail: "the emulator exited (code 1) before it booted; its log ends: bye",
        emulatorVersion,
        kind: "host-gpu-checked",
        output: ["starting", "bye"],
        usable: false,
      },
      registry,
    );

    expect(sink.records.map(({ fields, level, message }) => ({ fields, level, message }))).toEqual([
      {
        fields: { detail: "Apple M3 Pro", emulatorVersion, usable: true },
        level: "info",
        message: "Android host GPU check: usable",
      },
      {
        fields: { detail: "the emulator chose swangle", emulatorVersion, usable: false },
        level: "warn",
        message: "Android host GPU check: not usable",
      },
      {
        fields: {
          detail: "the emulator exited (code 1) before it booted; its log ends: bye",
          emulatorVersion,
          output: ["starting", "bye"],
          usable: false,
        },
        level: "warn",
        message: "Android host GPU check: not usable",
      },
    ]);
  });

  it("a worker's discovered drivers boot within the deadlines of its config: ios.full.bootTimeoutMs, android.bootTimeoutMs", async () => {
    // why: a hand-off dropped in `discoverDrivers` leaves the driver on its 300 s default, so each case configures another value and watches the boot end exactly there.
    const bootIos = async (clock: FakeClock): Promise<readonly [Promise<unknown>]> => {
      const filesystem = new MemoryFilesystem();
      const udid = "00000000-0000-0000-0000-000000000001";
      const simctl = (...args: string[]) => ["simctl", "--set", IOS_ROOT, ...args];
      const runner = new ScriptedProcessRunner([
        { match: { command: "xcrun", args: simctl("boot", udid) } },
        { hangs: true, match: { command: "xcrun", args: simctl("bootstatus", udid, "-b") } },
        { match: { command: "xcrun", args: simctl("shutdown", udid) } },
      ]);
      const { drivers } = await discoverIos({
        clock,
        filesystem,
        iosConfig: { ...iosDriverConfig.defaults, full: { bootTimeoutMs: 400_000 } },
        processRunner: runner,
      });
      const driver = drivers.find((candidate) => candidate.platform === "ios");
      await filesystem.mkdirp(join(IOS_ROOT, udid, "data"));
      const ready = driver!.makeReady(
        {
          address: udid,
          deviceId: udid,
          physical: false,
          driverData: {
            deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
            name: "simlock-device-1",
            runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
            udid,
          },
        },
        { mode: "full", purpose: "recover" },
      );
      for (let turn = 0; turn < 50 && runner.calls.length < 2; turn += 1) await Promise.resolve();
      return [ready];
    };
    const bootAndroid = async (clock: FakeClock): Promise<readonly [Promise<unknown>]> => {
      const filesystem = await androidSdk();
      await filesystem.mkdirp(SIMLOCK_HOME);
      await filesystem.writeFileAtomic(
        join(SIMLOCK_HOME, "adb-server.json"),
        JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
      );
      const runner = new ScriptedProcessRunner([]);
      // why: the emulator never finishes booting and never exits, so only the deadline ends the boot.
      vi.spyOn(runner, "spawn").mockImplementation((command, args, options) =>
        new ScriptedProcessRunner([{ hangs: true, match: { command, args } }]).spawn(
          command,
          args,
          options,
        ),
      );
      vi.spyOn(runner, "run").mockImplementation((_command, args) =>
        Promise.resolve({
          code: 0,
          stderr: "",
          stdout: args.at(-1) === "sys.boot_completed" ? "0\n" : "",
        }),
      );
      const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
        androidConfig: {
          ...androidDriverConfig.defaults,
          bootTimeoutMs: 600_000,
          emulator: { ...androidDriverConfig.defaults.emulator, gpu: "auto" },
        },
        clock,
        processRunner: runner,
      });
      const driver = drivers.find((candidate) => candidate.platform === "android");
      const avdHome = join(ANDROID_ROOT, "device-1");
      await filesystem.mkdirp(join(avdHome, "simlock.avd"));
      const ready = driver!.makeReady(
        {
          address: "emulator-5586",
          deviceId: "device-1",
          physical: false,
          driverData: {
            avdHome,
            avdName: "simlock",
            configHash: "hash",
            port: 5586,
            serial: "emulator-5586",
          },
        },
        { mode: "full", purpose: "recover" },
      );
      return [ready];
    };

    for (const { configuredMs, boot, stepMs } of [
      { configuredMs: 400_000, boot: bootIos, stepMs: 400_000 },
      { configuredMs: 600_000, boot: bootAndroid, stepMs: 1_000 },
    ]) {
      const clock = new FakeClock();
      const [ready] = await boot(clock);
      const state = promiseState(ready);
      const failed = ready.then(
        () => undefined,
        (error: unknown) => error,
      );
      // why: Android arms each poll's delay only after the previous one fired, so its clock moves in steps; iOS's deadline is one timer.
      for (let elapsed = 0; elapsed < configuredMs - 1; elapsed += stepMs) {
        expect(state.state, `still booting at ${String(elapsed)} ms`).toBe("pending");
        if (stepMs < configuredMs) {
          await vi.waitFor(() => expect(clock.pendingTimerCount).toBeGreaterThan(0));
        }
        clock.advance(Math.min(stepMs, configuredMs - 1 - elapsed));
        for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
      }
      expect(state.state, `still booting at ${String(configuredMs - 1)} ms`).toBe("pending");

      if (stepMs < configuredMs) {
        await vi.waitFor(() => expect(clock.pendingTimerCount).toBeGreaterThan(0));
      }
      clock.advance(1);
      await expect(failed).resolves.toMatchObject({ name: "BootTimeoutError" });
    }
  });

  async function androidSdk(
    without: readonly (keyof typeof binaries)[] = [],
  ): Promise<MemoryFilesystem> {
    const filesystem = new MemoryFilesystem();
    process.env.ANDROID_HOME = "/android-sdk";
    for (const [name, binary] of Object.entries(binaries)) {
      if (without.includes(name as keyof typeof binaries)) continue;
      await filesystem.mkdirp(binary.slice(0, binary.lastIndexOf("/")));
      await filesystem.writeFileAtomic(binary, "binary");
    }
    return filesystem;
  }

  it("reads no published list when it starts the drivers, and each platform's own once an install asks what it needs", async () => {
    const filesystem = await androidSdk();
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const publishedLists = new FakePublishedListReader();
    const android = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
      publishedLists,
    });
    const ios = await discoverIos({ publishedLists });
    const driverFor = (platform: string) =>
      [...ios.drivers, ...android.drivers].find((driver) => driver.platform === platform);
    expect(publishedLists.requests).toEqual([]);

    const options = { signal: new AbortController().signal };
    await driverFor("ios")?.componentFootprint("18.5", options);
    await driverFor("android")?.componentFootprint("33", options);

    expect(publishedLists.requests.map(({ url }) => new URL(url).host)).toEqual([
      "devimages-cdn.apple.com",
      "dl.google.com",
    ]);
  });

  it("starts an iOS driver that offers no runtime for another CPU than this machine's", async () => {
    const publishedLists = new FakePublishedListReader();
    publishAppleList(publishedLists);
    for (const [hostArch, code] of [
      ["arm64", undefined],
      ["x64", "nothing-listed"],
    ] as const) {
      const { drivers } = await discoverIos({
        hostArch,
        processRunner: new ScriptedProcessRunner([
          {
            match: {
              args: ["-version", "-sdk", "iphonesimulator", "SDKVersion"],
              command: "xcodebuild",
            },
            result: { code: 0, stderr: "", stdout: "26.5\n" },
          },
          {
            match: { args: ["-convert", "json", "-o", "-", "-"], command: "/usr/bin/plutil" },
            result: {
              code: 0,
              stderr: "",
              stdout: appleList([{ architectures: ["arm64"], version: "26.5" }]),
            },
          },
          {
            match: {
              args: ["simctl", "--set", IOS_ROOT, "list", "-j", "devicetypes", "runtimes"],
              command: "xcrun",
            },
            result: {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                devicetypes: [{ identifier: "iPhone-16", name: "iPhone 16" }],
                runtimes: [],
              }),
            },
          },
        ]),
        publishedLists,
      });
      const offer = await drivers
        .find(({ platform }) => platform === "ios")
        ?.availableComponents({ signal: new AbortController().signal });

      expect(offer, hostArch).toMatchObject(
        code === undefined ? { components: [{ version: "26.5" }] } : { unavailable: { code } },
      );
    }
  });

  it("tells the daemon once, through the bus and the sink, that a listed backend which could not start has started, and nothing more at its next check", async () => {
    const clock = new FakeClock();
    const eventBus = new EventBus(clock);
    const started: unknown[] = [];
    eventBus.subscribe("driver.backend-started", (envelope) => started.push(envelope.payload));
    const sink = createBackendStartSink();
    const resumed: string[] = [];
    const down = new BackendRejectedError("engine-unreachable", "the engine does not answer");
    const late = fakeBackendFactory("late");
    let engineAnswers = false;
    const filesystem = await androidSdk();
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const { backendRejections, drivers } = await discoverAndroid(
      filesystem,
      new FakeTcpProbe([5038]),
      [4242],
      {
        androidBackendFactories: [
          {
            ...late,
            start: async (phones) => {
              if (!engineAnswers) throw down;
              return late.start(phones);
            },
          },
        ],
        androidVirtualDevices: ["late"],
        backendStartSink: sink,
        clock,
        eventBus,
      },
    );
    const driver = drivers.find((candidate) => candidate.platform === "android");

    expect(backendRejections.map(({ payload }) => payload.backend)).toEqual(["late"]);
    expect(backendsOf(driver)).toEqual([]);

    engineAnswers = true;
    await advanceUntil(clock, () => started.length > 0, { stepMs: 30_000, withinMs: 30_000 });
    sink.bind((platform, backend) => resumed.push(`${platform}:${backend}`));

    expect(started).toEqual([{ backend: "late", platform: "android" }]);
    expect(resumed).toEqual(["android:late"]);
    expect(backendsOf(driver)).toEqual(["late"]);

    clock.advance(30_000);
    await vi.dynamicImportSettled();
    expect(started).toHaveLength(1);
    expect(resumed).toHaveLength(1);
  });

  it("tells the bus once, as driver.backend-rejected, that a running backend's engine stopped answering, and takes it out of the platform driver", async () => {
    const clock = new FakeClock();
    const eventBus = new EventBus(clock);
    const rejected: unknown[] = [];
    eventBus.subscribe("driver.backend-rejected", (envelope) => rejected.push(envelope.payload));
    const late = fakeBackendFactory("late");
    let engineAnswers = true;
    const filesystem = await androidSdk();
    await filesystem.mkdirp(SIMLOCK_HOME);
    await filesystem.writeFileAtomic(
      join(SIMLOCK_HOME, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const { drivers } = await discoverAndroid(filesystem, new FakeTcpProbe([5038]), [4242], {
      androidBackendFactories: [
        {
          ...late,
          start: async (phones) =>
            Object.assign(await late.start(phones), {
              check: async () => {
                if (!engineAnswers) {
                  throw new BackendRejectedError("engine-unreachable", "the engine stopped");
                }
              },
            }),
        },
      ],
      androidVirtualDevices: ["late"],
      clock,
      eventBus,
    });
    const driver = drivers.find((candidate) => candidate.platform === "android");
    expect(backendsOf(driver)).toEqual(["late"]);
    expect(rejected).toEqual([]);

    engineAnswers = false;
    await advanceUntil(clock, () => rejected.length > 0, { stepMs: 30_000, withinMs: 30_000 });
    expect(rejected).toEqual([
      {
        backend: "late",
        message: "the engine stopped",
        platform: "android",
        reason: "engine-unreachable",
      },
    ]);
    expect(backendsOf(driver)).toEqual([]);
  });

  async function discoverAndroid(
    filesystem: MemoryFilesystem,
    tcpProbe: FakeTcpProbe,
    livePids: readonly number[] = [],
    overrides: Partial<
      Pick<
        DriverDiscoveryContext,
        | "androidVirtualDevices"
        | "recordedBackends"
        | "androidBackendFactories"
        | "backendStartSink"
        | "eventBus"
        | "androidConfig"
        | "clock"
        | "androidDefaultImageTag"
        | "hostArch"
        | "logger"
        | "processRunner"
        | "publishedLists"
      >
    > = {},
  ) {
    return discoverDrivers({
      database: await memoryAndroidSourceDatabase(),
      clock: new FakeClock(),
      driversConfig: {},
      eventBus: new EventBus(new FakeClock()),
      filesystem,
      hostArch: "arm64",
      ...overrides,
      hostPlatform: "linux",
      idGenerator: new CryptoIdGenerator(),
      instanceId: INSTANCE_ID,
      logger:
        overrides.logger ??
        new JsonLinesLogger({
          clock: new FakeClock(),
          level: "debug",
          sink: new MemoryLogSink(),
        }),
      processRunner: overrides.processRunner ?? new ScriptedProcessRunner([]),
      processSupervisor: new FakeProcessSupervisor(livePids),
      publishedLists: overrides.publishedLists ?? new FakePublishedListReader(),
      registry: await emptyRegistry(),
      simlockHome: SIMLOCK_HOME,
      tcpProbe,
    });
  }
});

// why: `ensureOwnedRoot` resolves the configured root, so on Windows the driver reads `D:\home\...`.
const IOS_ROOT = resolve(SIMLOCK_HOME, "devices", "ios");
const CUSTOM_IOS_ROOT = resolve(SIMLOCK_HOME, "elsewhere", "ios-devices");
const ANDROID_ROOT = resolve(SIMLOCK_HOME, "devices", "android");

const INSTANCE_ID = "instance-1";

async function foreignOwnedRoot(): Promise<MemoryFilesystem> {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(IOS_ROOT);
  await filesystem.writeFileAtomic(
    join(IOS_ROOT, OWNED_ROOT_MARKER_FILE),
    JSON.stringify({
      instanceId: "someone-else",
      owner: "simlock",
      platform: "ios",
      schemaVersion: 1,
    }),
  );
  return filesystem;
}

async function refusedRoot(filesystem: MemoryFilesystem): Promise<OwnedRootError> {
  try {
    await IosSimctlDriver.create({
      clock: new FakeClock(),
      database: await memorySourceDatabase(),
      driverConfig: {},
      filesystem,
      idGenerator: new CryptoIdGenerator(),
      instanceId: INSTANCE_ID,
      processRunner: new ScriptedProcessRunner([]),
      simlockHome: SIMLOCK_HOME,
    });
  } catch (error: unknown) {
    return error as OwnedRootError;
  }
  throw new Error("expected the iOS device root to be refused");
}

function databaseOf(overrides: { readonly database?: SqliteDatabase }) {
  return overrides.database ?? memorySourceDatabase();
}

/** why: with the sandbox on, the refusal a cleanup test starts from is reached only on a Mac the sandbox was checked on, with its files built. */
async function passedSandboxChecks(filesystem: MemoryFilesystem, enabled: boolean) {
  if (!enabled) return [];
  const jailDirectory = fileURLToPath(new URL("../jail", import.meta.url));
  await filesystem.mkdirp(jailDirectory);
  for (const file of ["simlock-jail", "libsimlock-jail.dylib", "profile.sb"]) {
    await filesystem.writeFileAtomic(join(jailDirectory, file), "");
  }
  return [
    { command: "sysctl", args: ["-n", "hw.optional.arm64"], stdout: "1\n" },
    { command: "sw_vers", args: ["-productVersion"], stdout: "27.0\n" },
    { command: "xcodebuild", args: ["-version"], stdout: "Xcode 27.0\n" },
  ].map(({ command, args, stdout }) => ({
    match: { command, args },
    result: { code: 0, stderr: "", stdout },
  }));
}

async function discoverIos(
  overrides: {
    readonly clock?: FakeClock;
    readonly database?: SqliteDatabase;
    readonly filesystem?: MemoryFilesystem;
    readonly hostArch?: string;
    readonly hostPlatform?: NodeJS.Platform;
    readonly idGenerator?: IdGenerator;
    readonly iosConfig?: DriverDiscoveryContext["iosConfig"];
    readonly driversConfig?: DriverDiscoveryContext["driversConfig"];
    readonly processRunner?: ScriptedProcessRunner;
    readonly publishedLists?: FakePublishedListReader;
    readonly sink?: MemoryLogSink;
  } = {},
) {
  const { hostArch, publishedLists } = {
    hostArch: "arm64",
    publishedLists: new FakePublishedListReader(),
    ...overrides,
  };
  return discoverDrivers({
    database: await databaseOf(overrides),
    clock: overrides.clock ?? new FakeClock(),
    ...(overrides.iosConfig === undefined ? {} : { iosConfig: overrides.iosConfig }),
    driversConfig: overrides.driversConfig ?? {},
    eventBus: new EventBus(new FakeClock()),
    filesystem: overrides.filesystem ?? new MemoryFilesystem(),
    hostArch,
    hostPlatform: overrides.hostPlatform ?? "darwin",
    idGenerator: overrides.idGenerator ?? new CryptoIdGenerator(),
    instanceId: INSTANCE_ID,
    logger: new JsonLinesLogger({
      clock: new FakeClock(),
      level: "debug",
      sink: overrides.sink ?? new MemoryLogSink(),
    }),
    processRunner: overrides.processRunner ?? new ScriptedProcessRunner([]),
    processSupervisor: new FakeProcessSupervisor(),
    publishedLists,
    registry: await emptyRegistry(),
    simlockHome: SIMLOCK_HOME,
    tcpProbe: new FakeTcpProbe(),
  });
}

describe("deviceModeWiring", () => {
  it.each(["slim", "full"] as const)(
    "maps ios.defaultMode %s to the default-mode map and to whether the iOS default is slim, and ios.modes to the served-mode map",
    (defaultMode) => {
      expect(
        deviceModeWiring({
          android: { defaultModels: {}, virtualDevices: true, virtualTags: [] },
          ios: {
            defaultMode,
            defaultModels: {},
            modes: ["slim", "full"],
            virtualDevices: true,
            virtualTags: [],
          },
        }),
      ).toMatchObject({
        defaultModes: { ios: defaultMode },
        servedModes: { ios: ["slim", "full"] },
        slimByDefault: defaultMode === "slim",
      });
    },
  );

  it("passes android.defaultImageTag to leasing as the Android default tag, and nothing when it is unset", () => {
    const ios = {
      defaultMode: "full",
      defaultModels: {},
      modes: ["slim", "full"],
      virtualDevices: true,
      virtualTags: [],
    } as const;

    expect(
      deviceModeWiring({
        android: {
          defaultImageTag: "google_apis_playstore",
          defaultModels: {},
          virtualDevices: true,
          virtualTags: [],
        },
        ios,
      }).defaultImageTags,
    ).toEqual({ android: "google_apis_playstore" });
    expect(
      deviceModeWiring({
        android: { defaultModels: {}, virtualDevices: true, virtualTags: [] },
        ios,
      }).defaultImageTags,
    ).toStrictEqual({});
  });
});

describe("modelPreferenceWiring", () => {
  const drivers = [
    {
      defaultModels: { phone: ["iPhone 17", "iPhone 16"], tablet: ["iPad (A16)"] },
      platform: "ios" as const,
    },
    { defaultModels: { phone: ["Pixel 9"] }, platform: "android" as const },
  ];
  const config = (
    ios: Config["ios"]["defaultModels"],
    android: Config["android"]["defaultModels"],
  ) =>
    ({
      android: { defaultModels: android },
      ios: { defaultModels: ios },
    }) as Pick<Config, "android" | "ios">;

  it("puts the configured names of a class before the driver's built-in ones", () => {
    expect(
      modelPreferenceWiring(
        config({ phone: ["iPhone 15", "iPhone 14"] }, { phone: ["Pixel 7"] }),
        drivers,
      ),
    ).toEqual({
      android: { phone: ["Pixel 7", "Pixel 9"] },
      ios: { phone: ["iPhone 15", "iPhone 14", "iPhone 17", "iPhone 16"], tablet: ["iPad (A16)"] },
    });
  });

  it("is the driver's built-in list alone for a class the config does not name", () => {
    expect(modelPreferenceWiring(config({}, {}), drivers)).toEqual({
      android: { phone: ["Pixel 9"] },
      ios: { phone: ["iPhone 17", "iPhone 16"], tablet: ["iPad (A16)"] },
    });
  });

  it("keeps a configured class the driver has no built-in list for", () => {
    expect(
      modelPreferenceWiring(config({ vision: ["Apple Vision Pro"] }, {}), drivers).ios?.vision,
    ).toEqual(["Apple Vision Pro"]);
  });

  it("leaves out a platform with no driver", () => {
    expect(modelPreferenceWiring(config({}, {}), [drivers[0]!])).not.toHaveProperty("android");
  });
});

describe("slim diagnostic bridging", () => {
  it("emits device.slimmed under the registry's id of the simulator the driver slimmed, not its UDID, and none for a simulator the registry does not hold", async () => {
    const clock = new FakeClock(1_000);
    const eventBus = new EventBus(clock);
    const ids = ["other-simulator", "slimmed-simulator"];
    const registry = await loadTestRegistry({
      clock,
      eventBus,
      idGenerator: { generate: () => ids.shift() ?? "unexpected" },
    });
    const spec = {
      physical: false,
      model: "iPhone 17",
      osVersion: "27.2",
      platform: "ios",
    } as const;
    await registry.registerDevice({
      driverData: { fakeDeviceId: "0B6E4C1D-0000-4000-8000-000000000001" },
      driverDeviceId: "0B6E4C1D-0000-4000-8000-000000000001",
      provisionDuration: 0,
      spec,
    });
    await registry.registerDevice({
      driverData: { fakeDeviceId: "22CC76C9-90EC-480F-B94F-B1522949F549" },
      driverDeviceId: "22CC76C9-90EC-480F-B94F-B1522949F549",
      provisionDuration: 0,
      spec,
    });
    const seen: unknown[] = [];
    eventBus.subscribeAll((envelope) => seen.push(envelope));
    const bridge = emitSlimDiagnostic(eventBus, registry);

    // why: the iOS driver's device id is the simulator's UDID, the same value as its address (`IosSimctlDriver.listManaged`).
    bridge({
      address: "22CC76C9-90EC-480F-B94F-B1522949F549",
      categories: ["siri", "spotlight"],
      deviceId: "22CC76C9-90EC-480F-B94F-B1522949F549",
      durationMs: 12_000,
      labelCount: 170,
      signature: "sig-abc123",
      unknownLabels: ["com.apple.unknown-daemon"],
    });

    expect(seen).toEqual([
      expect.objectContaining({
        event: "device.slimmed",
        module: "driver-diagnostics",
        payload: {
          address: "22CC76C9-90EC-480F-B94F-B1522949F549",
          categories: ["siri", "spotlight"],
          deviceId: "dev_slimmed-simulator",
          durationMs: 12_000,
          labelCount: 170,
          platform: "ios",
          signature: "sig-abc123",
          unknownLabels: ["com.apple.unknown-daemon"],
        },
      }),
    ]);

    bridge({
      address: "FFFFFFFF-0000-4000-8000-000000000009",
      categories: [],
      deviceId: "FFFFFFFF-0000-4000-8000-000000000009",
      durationMs: 1,
      labelCount: 0,
      signature: "sig-unregistered",
      unknownLabels: [],
    });

    expect(seen).toHaveLength(1);
  });
});

describe("processRunnerFor", () => {
  async function runOnce(level: "debug" | "info") {
    const clock = new FakeClock(1_000);
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock, level: "debug", sink });
    const inner = new ScriptedProcessRunner([
      { match: { args: ["devices"], command: "adb" }, result: { code: 0, stderr: "", stdout: "" } },
    ]);

    await processRunnerFor(level, inner, logger, clock).run("adb", ["devices"], {
      timeoutMs: 1_000,
    });
    return sink.records.filter((record) => record.message === "process");
  }

  it.each([
    { level: "info", expected: [] },
    {
      level: "debug",
      expected: [
        expect.objectContaining({
          level: "debug",
          module: "daemon.process",
          fields: expect.objectContaining({ command: "adb", args: ["devices"], code: 0 }),
        }),
      ],
    },
  ] as const)(
    "at log.level: $level a command leaves the expected process lines",
    async ({ level, expected }) => {
      expect(await runOnce(level)).toEqual(expected);
    },
  );
});

describe("discoverDrivers with SIMLOCK_DRIVERS_MODULE", () => {
  const previousModule = process.env.SIMLOCK_DRIVERS_MODULE;

  afterEach(() => {
    if (previousModule === undefined) {
      delete process.env.SIMLOCK_DRIVERS_MODULE;
    } else {
      process.env.SIMLOCK_DRIVERS_MODULE = previousModule;
    }
  });

  async function discover(sink: MemoryLogSink) {
    const logger = new JsonLinesLogger({ clock: new FakeClock(), level: "debug", sink });
    return discoverDrivers({
      database: await memorySourceDatabase(),
      clock: new FakeClock(),
      driversConfig: {},
      eventBus: new EventBus(new FakeClock()),
      filesystem: new MemoryFilesystem(),
      hostArch: "arm64",
      hostPlatform: "linux",
      idGenerator: new CryptoIdGenerator(),
      instanceId: "instance-1",
      logger,
      processRunner: new ScriptedProcessRunner([]),
      processSupervisor: new FakeProcessSupervisor(),
      publishedLists: new FakePublishedListReader(),
      registry: await emptyRegistry(),
      simlockHome: "/home/.simlock",
      tcpProbe: new FakeTcpProbe(),
    });
  }

  it("substitutes discovery with the module's createDrivers(context)", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers(context) {
         return [{ platform: "ios", fromModule: true, sawContext: typeof context.logger === "object" }];
       }`,
    );
    const sink = new MemoryLogSink();

    const { drivers, rejections } = await discover(sink);

    expect(drivers).toEqual([{ platform: "ios", fromModule: true, sawContext: true }]);
    expect(rejections).toEqual([]);
  });

  it("takes the module's prerequisiteChecks export in place of the real checks", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers() { return []; }
       export const prerequisiteChecks = [{ platform: "android", fromModule: true, check: async () => [] }];`,
    );

    const { prerequisiteChecks } = await discover(new MemoryLogSink());

    expect(prerequisiteChecks).toEqual([expect.objectContaining({ fromModule: true })]);
  });

  it("hands each driver its own section of the config, android.emulator and ios.simulator as set and ios.slim defaulted, to driver discovery when the daemon starts", async () => {
    const key = "__simlockDiscoveredDriverConfig";
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers(context) {
         globalThis.${key} = {
           emulator: context.androidConfig.emulator,
           simulator: context.iosConfig.simulator,
           slim: context.iosConfig.slim,
         };
         return [];
       }`,
    );
    const emulator = { audio: false, bootAnimation: false, gpu: "host", headless: true };
    const simulator = { audio: false, headless: true };

    try {
      await start({
        configOverrides: { android: { emulator }, ios: { simulator } },
        drivers: undefined,
      });

      expect((globalThis as Record<string, unknown>)[key]).toEqual({
        emulator,
        simulator: { ...simulator, createTimeoutMs: 30_000, maxConcurrentBoots: 1 },
        slim: { bootTimeoutMs: 600_000 },
      });
    } finally {
      delete (globalThis as Record<string, unknown>)[key];
    }
  });

  it("starts its drivers with ios.full.bootTimeoutMs and android.bootTimeoutMs from its config", async () => {
    const key = "__simlockDiscoveredBootTimeouts";
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers(context) {
         globalThis.${key} = [context.iosConfig.full.bootTimeoutMs, context.androidConfig.bootTimeoutMs];
         return [];
       }`,
    );

    try {
      await start({
        configOverrides: {
          android: { bootTimeoutMs: 600_000 },
          ios: { full: { bootTimeoutMs: 400_000 } },
        },
        drivers: undefined,
      });

      expect((globalThis as Record<string, unknown>)[key]).toEqual([400_000, 600_000]);
    } finally {
      delete (globalThis as Record<string, unknown>)[key];
    }
  });

  it("a throwing event subscriber writes nothing through console.error", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers(context) {
         context.eventBus.subscribe("daemon.started", () => {
           throw new Error("subscriber broke");
         });
         return [];
       }`,
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await start({ drivers: undefined });

      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("supports a synchronous createDrivers returning an array directly", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(
      `export function createDrivers() { return []; }`,
    );

    await expect(discover(new MemoryLogSink())).resolves.toEqual({
      backendRejections: [],
      cleanupDrivers: [],
      drivers: [],
      prerequisiteChecks: [],
      rejections: [],
    });
  });

  it("fails loudly when the module has no createDrivers export", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = await writeModule(`export const nope = 1;`);

    await expect(discover(new MemoryLogSink())).rejects.toThrow(/createDrivers/);
  });

  it("fails loudly when the module cannot be imported", async () => {
    process.env.SIMLOCK_DRIVERS_MODULE = join(
      tmpdir(),
      "simlock-drivers-module-does-not-exist.mjs",
    );

    await expect(discover(new MemoryLogSink())).rejects.toThrow(
      /simlock-drivers-module-does-not-exist/,
    );
  });
});
