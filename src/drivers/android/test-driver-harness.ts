import type { Logger } from "../../ports/logging/index.js";
import { join } from "node:path";
import { MemoryFilesystem, type Filesystem } from "../../ports/filesystem/index.js";
import { type ProcessResult, type ProcessRunner } from "../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { FakeProcessSupervisor, type ProcessTable } from "../../ports/supervision/index.js";
import {
  FakeTcpListenerFactory,
  FakeTcpProbe,
  FakeTcpStreamConnector,
} from "../../ports/tcp/index.js";
import { type DeviceProfileSource } from "./device-profile-source.js";
import { avdDriverConfig } from "./backends/avd/definition.js";
import type { RedroidSettings } from "./backends/redroid/definition.js";
import type {
  BackendModule,
  BackendRejection,
  Driver,
  DriverDevice,
} from "../../driver-api/index.js";
import type { DeviceTcp } from "../../driver-api/io/tcp/index.js";
import { createPlatformDriver } from "../platform/index.js";
import {
  androidBackendModules,
  type AndroidDriverDiagnostic,
  type AndroidDriverOptions,
  type AndroidEmulatorLaunchOptions,
  type AndroidServices,
  createAndroidServices,
} from "./index.js";
import {
  sdk,
  home,
  memoryAndroidSourceDatabase,
  processResult,
  pixelDevices,
  simlockHome,
  instanceId,
  avdDirectory,
  binaries,
} from "./test-sdk-fixtures.js";
import {
  EmulatorExitingRunner,
  makingTheSeed,
  writeSeedFiles,
  androidFilesystem,
  copyBootExpectations,
  markWriteExpectation,
} from "./test-seed-harness.js";

export function bootProbes(runner: ScriptedProcessRunner): number {
  return runner.calls.filter((call) => call.args.includes("sys.boot_completed")).length;
}

type LooseDevice = DriverDevice & { readonly physical?: boolean };

type Loose<Verb> = Verb extends (device: infer _Device, ...rest: infer Rest) => infer Result
  ? (device: LooseDevice, ...rest: Rest) => Result
  : never;

/** why: the platform driver with the verbs the emulator backend always offers, which `Driver` leaves optional for other platforms; a device is taken as these tests write it, without the `physical` a virtual one leaves false. */
export type AndroidTestDriver = Omit<
  Driver,
  "deviceTcp" | "makeReady" | "shutdown" | "destroy" | "saveSource" | "reclaim" | "reclaimStrategy"
> &
  Required<
    Pick<
      Driver,
      | "advisories"
      | "appFiles"
      | "cpuRoot"
      | "defaultSeedImageTag"
      | "dispose"
      | "ensureSeed"
      | "findLegacy"
      | "needsSeedMake"
      | "passthrough"
      | "revalidateRoot"
      | "toolVersions"
    >
  > & {
    readonly appFiles: NonNullable<Driver["appFiles"]>;
    readonly deviceTcp: Required<DeviceTcp> | undefined;
    readonly destroy: Loose<Driver["destroy"]>;
    readonly destroyLegacy: Loose<NonNullable<Driver["destroyLegacy"]>>;
    readonly leaseEnvironment: Loose<Driver["leaseEnvironment"]>;
    readonly makeReady: (
      device: LooseDevice,
      options?: Pick<Parameters<Driver["makeReady"]>[1], "purpose">,
    ) => ReturnType<Driver["makeReady"]>;
    readonly reclaim: Loose<Driver["reclaim"]>;
    readonly reclaimStrategy: Loose<Driver["reclaimStrategy"]>;
    readonly saveSource: Loose<Driver["saveSource"]>;
    /** why: what the platform lends its backends, for a test of a part that no verb of the driver shows, such as the end of a device's tunnels. */
    readonly services: AndroidServices;
    readonly shutdown: Loose<Driver["shutdown"]>;
  };

/** why: the Android platform as the daemon builds it: the services, then the platform driver over the build's modules, with the emulator backend listed. */
export async function androidDriverOver(
  options: AndroidDriverOptions,
  over: {
    readonly listed?: readonly string[];
    readonly modules?: readonly BackendModule<AndroidServices>[];
    readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  } = {},
): Promise<AndroidTestDriver> {
  const { services, shared } = await createAndroidServices(options);
  const { driver } = await createPlatformDriver({
    // why: only the 30 s check of a backend's engine runs on it; a clock of its own keeps that timer out of the ones a test counts and advances.
    clock: new FakeClock(),
    listed: over.listed ?? ["avd"],
    modules: over.modules ?? androidBackendModules,
    ...(over.onRejected === undefined ? {} : { onRejected: over.onRejected }),
    platform: "android",
    recorded: [],
    services,
    shared,
  });
  return Object.assign(driver, { services }) as AndroidTestDriver;
}

export const adbServerPort = 5038;

export const adbServerPid = 4242;

export const adbRecordPath = `${simlockHome}/adb-server.json`;

export const scopedEnv = {
  ANDROID_ADB_SERVER_PORT: String(adbServerPort),
  ANDROID_AVD_HOME: avdDirectory,
  ANDROID_HOME: sdk,
} as const;

export const PHYSICAL_DEVICE = {
  address: "R58M123ABC",
  deviceId: "R58M123ABC",
  driverData: {},
  enrolledApps: ["com.example.kept"],
  physical: true,
} as const;

/** why: X10: the shared helpers launch with the emulator's own GPU choice unless a test names a mode, since `host-if-usable` would make every scripted seed start with a trial boot. */
export const autoGpuLaunch: AndroidEmulatorLaunchOptions = {
  ...avdDriverConfig.defaults.emulator,
  gpu: "auto",
};

/** why: the arguments of every emulator start, in order. */
export function emulatorLaunchArgs(runner: ScriptedProcessRunner): (readonly string[])[] {
  return runner.calls
    .filter((call) => call.command === binaries.emulator && call.args.includes("-avd"))
    .map((call) => call.args);
}

/**
 * why: a driver and the copy it provisioned: the seed is made (scripted) and copied, so what a test
 * scripts after `afterwards` is about that copy. The seed's id is the second the generator gives
 * and the copy's the first, so a copy's folder is `<root>/simlock_one/` and the mark token of its
 * first boot is the third id, `device-3`.
 */
// fallow-ignore-next-line complexity -- one test harness builder; each option is a plain pass-through to a collaborator.
export async function provisionedHarness(
  options: {
    readonly bootCompleted?: string;
    readonly config?: string;
    /** why: the worker's `android.dnsServers`, unset unless a test says otherwise. */
    readonly dnsServers?: string;
    readonly emulator?: AndroidEmulatorLaunchOptions;
    readonly filesystem?: MemoryFilesystem;
    readonly emulatorFlags?: readonly string[];
    readonly ids?: readonly string[];
    readonly initialAdbFailures?: number;
    readonly tcpListener?: FakeTcpListenerFactory;
    readonly unsettledPmAnswers?: readonly ProcessResult[];
    readonly bootTimeoutMs?: number;
    readonly firstMarkToken?: string;
    readonly afterwards?: readonly ScriptedProcessExpectation[];
  } = {},
) {
  const filesystem = await androidFilesystem({}, options.filesystem);
  const ids = options.ids ?? ["one", "two"];
  const seedHome = join(avdDirectory, "sources", `seed_${ids[1] ?? "two"}`);
  const copyHome = join(avdDirectory, `simlock_${ids[0] ?? "one"}`);
  await writeSeedFiles(filesystem, seedHome, options.config);
  const tcpProbe = new FakeTcpProbe([adbServerPort]);
  const clock = new FakeClock();
  const expectations: ScriptedProcessExpectation[] = [
    processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ...makingTheSeed(seedHome, "Android emulator version 36.1.9", options.emulatorFlags),
    ...copyBootExpectations({ ...options, copyHome }),
  ];
  if ((options.bootCompleted ?? "1\n").trim() === "1") {
    expectations.push(markWriteExpectation("emulator-5586", options.firstMarkToken ?? "device-3"));
  }
  expectations.push(...(options.afterwards ?? []));
  const runner = new EmulatorExitingRunner(expectations);
  const driver = await createDriver(filesystem, runner, {
    clock,
    ...(options.dnsServers === undefined ? {} : { dnsServers: options.dnsServers }),
    ...(options.emulator === undefined ? {} : { emulator: options.emulator }),
    ids,
    ...(options.tcpListener === undefined ? {} : { tcpListener: options.tcpListener }),
    ...(options.bootTimeoutMs === undefined ? {} : { bootTimeoutMs: options.bootTimeoutMs }),
    tcpProbe,
  });
  const spec = await driver.resolveSpec({
    model: "Pixel 5",
    osVersion: "34",
    platform: "android",
  });
  const device = await driver.provision(spec);

  return { clock, copyHome, device, driver, filesystem, runner, seedHome, tcpProbe };
}

export async function createDriver(
  filesystem: Filesystem,
  processRunner: ProcessRunner,
  options: {
    readonly acceptAndroidLicenses?: boolean;
    /** why: `ANDROID_AVD_HOME` in the environment the daemon started with; unset by default. */
    readonly avdHome?: string;
    readonly clock?: FakeClock;
    /** why: a second driver over the same table is the daemon after a restart. */
    readonly database?: Awaited<ReturnType<typeof memoryAndroidSourceDatabase>>;
    /** why: the worker's `android.defaultImageTag`, unset unless a test says otherwise. */
    readonly defaultImageTag?: string;
    readonly deviceProfileSources?: readonly DeviceProfileSource[];
    readonly driverConfig?: Readonly<Record<string, string | number | boolean>>;
    readonly dnsServers?: string;
    readonly emulator?: AndroidEmulatorLaunchOptions;
    readonly extraEnv?: Readonly<Record<string, string>>;
    /** why: the ABI this host runs natively; `arm64-v8a` unless a test says otherwise. */
    readonly hostAbi?: string;
    readonly ids?: readonly string[];
    readonly logger?: Logger;
    readonly onDiagnostic?: (diagnostic: AndroidDriverDiagnostic) => void;
    readonly bootTimeoutMs?: number;
    /** why: a settle judges its copy idle from it; with none the driver offers no `settleSeed`. */
    readonly platform?: NodeJS.Platform;
    readonly processTable?: ProcessTable;
    readonly publishedLists?: PublishedListReader;
    readonly redroid?: RedroidSettings;
    readonly scrcpyServerPath?: string;
    readonly tcpListener?: FakeTcpListenerFactory;
    readonly tcpProbe?: FakeTcpProbe;
    readonly tcpStreamConnector?: FakeTcpStreamConnector;
  } = {},
  over?: Parameters<typeof androidDriverOver>[1],
): Promise<AndroidTestDriver> {
  let nextId = 0;
  const driverConfig = options.driverConfig ?? {};
  const configuredPort =
    typeof driverConfig["adbServerPort"] === "number"
      ? driverConfig["adbServerPort"]
      : adbServerPort;
  await recordRunningAdbServer(filesystem, configuredPort);
  return androidDriverOver(
    {
      ...onlyProvided(options),
      clock: options.clock ?? new FakeClock(),
      database: options.database ?? (await memoryAndroidSourceDatabase()),
      driverConfig,
      env: {
        ANDROID_HOME: sdk,
        ...options.extraEnv,
        ...(options.avdHome === undefined ? {} : { ANDROID_AVD_HOME: options.avdHome }),
      },
      filesystem,
      homeDirectory: home,
      hostAbi: options.hostAbi ?? "arm64-v8a",
      idGenerator: {
        generate: () => options.ids?.[nextId++] ?? `device-${nextId}`,
      },
      instanceId,
      processRunner,
      processSupervisor: new FakeProcessSupervisor([adbServerPid]),
      simlockHome,
      tcpProbe: options.tcpProbe ?? new FakeTcpProbe([configuredPort]),
    },
    over,
  );
}

/** why: the options this helper only forwards when a test actually set one -- `createAndroidServices`
 * declares them optional under `exactOptionalPropertyTypes`, so an absent one must be absent
 * rather than `undefined`. Split out of `createDriver` so that the list can keep growing
 * without the helper itself turning into a pile of conditionals. */
function onlyProvided(options: {
  readonly acceptAndroidLicenses?: boolean;
  readonly defaultImageTag?: string;
  readonly deviceProfileSources?: readonly DeviceProfileSource[];
  readonly dnsServers?: string;
  readonly emulator?: AndroidEmulatorLaunchOptions;
  readonly logger?: Logger;
  readonly onDiagnostic?: (diagnostic: AndroidDriverDiagnostic) => void;
  readonly bootTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly processTable?: ProcessTable;
  readonly publishedLists?: PublishedListReader;
  readonly redroid?: RedroidSettings;
  readonly scrcpyServerPath?: string;
  readonly tcpListener?: FakeTcpListenerFactory;
  readonly tcpStreamConnector?: FakeTcpStreamConnector;
}) {
  return {
    ...omitUndefined({
      defaultImageTag: options.defaultImageTag,
      publishedLists: options.publishedLists,
      tcpListener: options.tcpListener,
      scrcpyServerPath: options.scrcpyServerPath,
      tcpStreamConnector: options.tcpStreamConnector,
      acceptAndroidLicenses: options.acceptAndroidLicenses,
      deviceProfileSources: options.deviceProfileSources,
      logger: options.logger,
      onDiagnostic: options.onDiagnostic,
      platform: options.platform,
      processTable: options.processTable,
    }),
    config: omitUndefined({
      emulator: options.emulator ?? autoGpuLaunch,
      bootTimeoutMs: options.bootTimeoutMs,
      dnsServers: options.dnsServers,
      redroid: options.redroid,
    }),
  };
}

/** why: under `exactOptionalPropertyTypes` an absent option must be absent, not `undefined`. */
function omitUndefined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

export async function recordRunningAdbServer(
  filesystem: Filesystem,
  port = adbServerPort,
): Promise<void> {
  await filesystem.mkdirp(simlockHome);
  await filesystem.writeFileAtomic(
    adbRecordPath,
    JSON.stringify({ pid: adbServerPid, port, startedAt: 1 }),
  );
}
