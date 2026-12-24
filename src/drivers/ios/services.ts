import { join } from "node:path";
import type { DriverAdvisory } from "../../driver-api/index.js";
import { type EnsureOwnedRootOptions, OwnedRootError } from "../device-root/index.js";
import type { ProcessOutcome } from "./command-run.js";
import { type ScreenCapture } from "../../driver-api/io/screen/index.js";
import { type DeviceInputFactory } from "../../driver-api/io/input/index.js";
import type {
  BytePipeLauncher,
  ProcessSupervisor,
  ProcessTable,
} from "../../ports/supervision/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { SqliteDatabase, SqliteOpener } from "../../ports/storage/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../ports/tcp/index.js";
import type {
  SilenceFailedFact,
  SimulatorSlimming,
  SlimmedFact,
  SlimSkippedFact,
  WindowFailedFact,
} from "./backends/simctl/index.js";
import { defaultIosDeviceRoot, type IosSection } from "./definition.js";
import { simctlConfigOf } from "./backends/simctl/definition.js";
import { headlessNeedsDefaultSet } from "./device-set-leftovers.js";
import { createIosDeviceInput } from "./input/index.js";
import { type AttachedPhone, cameraAdvisories } from "./camera-advisory.js";
import type { PhoneFacts } from "./phone-screen.js";
import { createIosScreenCapture } from "./screen-capture.js";

export interface IosDriverOptions {
  readonly clock: Clock;
  readonly database: SqliteDatabase;
  readonly driverConfig: Readonly<Record<string, string | number | boolean>>;
  readonly filesystem: Filesystem;
  /** why: Node's name for the CPU, by which the runtimes this Mac cannot run are left out of what it offers. */
  readonly hostArch?: string | undefined;
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly processRunner: ProcessRunner;
  /** why: a settle judges its copy idle from the copy's own process tree (ADR 0090); with none given the driver offers no `settleSeed`. */
  readonly processTable?: ProcessTable;
  /** why: a sandboxed worker ends a deleted simulator's leftover processes by pid; with none given it ends none. */
  readonly processSupervisor?: ProcessSupervisor;
  /** why: reads Apple's list of runtimes (ADR 0148); with none given every install reserves the estimate. */
  readonly publishedLists?: PublishedListReader;
  readonly simlockHome: string;
  readonly uid?: number;
  /** why: the daemon's pid is named in the staging directory of a new root. */
  readonly pid?: number;
  readonly coreSimulatorRoot?: string;
  // why: where CoreSimulator keeps each simulator's log folder, which `simctl delete` leaves behind; with none given the driver deletes no log folder.
  readonly logsRoot?: string;
  // why: how a source's WALs are flushed when it is made; with none given the driver flushes nothing.
  readonly sqliteOpener?: SqliteOpener;
  // why: where launchd_sim keeps each simulator's overrides folder; a test points it elsewhere.
  readonly launchdOverridesRoot?: string;
  /** why: where the build put the sandbox's files (`dist/jail/`) and the environment its programs run with; with none given a sandboxed worker refuses iOS (`missing-files`). */
  readonly jail?: {
    readonly directory: string;
    readonly baseEnvironment: NodeJS.ProcessEnv;
    /** why: the home folder of the user the worker runs as, which the profile lets a simulator read agent-device's runner from. */
    readonly home: string;
    /** why: where every lease's folder lives (`<dataDir>/lease-files`), which the profile lets a granted simulator read. */
    readonly leaseFilesRoot: string;
  };
  readonly onSlimmed?: (fact: SlimmedFact) => void;
  readonly onSlimSkipped?: (fact: SlimSkippedFact) => void;
  /** why: the `ios` config section whole: each backend reads its own keys of it. */
  readonly config?: IosSection;
  readonly onSilenceFailed?: (fact: SilenceFailedFact) => void;
  readonly onWindowFailed?: (fact: WindowFailedFact) => void;
  readonly slimByDefault?: boolean;
  /** why: ADR 0133 §1: what slims a simulator, handed over by the daemon; with none given every simulator is full. */
  readonly slimming?: SimulatorSlimming;
  // why: the device input logs a Home press that did nothing; nothing else in the driver logs through it.
  readonly logger?: Logger;
  // why: a simulator reaches the worker's loopback, so its tunnels need these three ports from the daemon; with any one missing the driver offers no `deviceTcp`.
  readonly tcpListener?: TcpListenerFactory;
  readonly tcpProbe?: TcpProbe;
  readonly tcpStreamConnector?: TcpStreamConnector;
  // why: absent when this host has no way to run the capture program; the driver then offers no
  // screen at all rather than one that fails on every open.
  readonly screenCapture?: {
    readonly command: string;
    readonly deviceCommand?: string;
    readonly usbCommand?: string;
    readonly launcher: BytePipeLauncher;
    readonly baseEnvironment: NodeJS.ProcessEnv;
    readonly onLog?: (line: string) => void;
  };
}

/** why: ADR 0131 I12: what the iOS platform lends to its backend modules by name, never the driver, so a module imports no other module. */
export interface IosServices extends Pick<
  IosDriverOptions,
  | "clock"
  | "config"
  | "coreSimulatorRoot"
  | "database"
  | "filesystem"
  | "hostArch"
  | "idGenerator"
  | "instanceId"
  | "jail"
  | "launchdOverridesRoot"
  | "logger"
  | "logsRoot"
  | "onSilenceFailed"
  | "onSlimmed"
  | "onSlimSkipped"
  | "onWindowFailed"
  | "processRunner"
  | "processSupervisor"
  | "publishedLists"
  | "processTable"
  | "simlockHome"
  | "slimByDefault"
  | "slimming"
  | "sqliteOpener"
  | "tcpListener"
  | "tcpProbe"
  | "tcpStreamConnector"
> {
  /** why: the device set every scoped command names: Simlock's own, or Xcode's under `deviceSet: default`. */
  readonly deviceRoot: string;
  /** why: how the owned set was proven, for a backend that proves it again before it destroys; `undefined` under Xcode's set, which nobody owns. */
  readonly rootOptions: EnsureOwnedRootOptions | undefined;
  readonly input: DeviceInputFactory | undefined;
  readonly screenCapture: ScreenCapture | undefined;
  /** why: called by the `open` of the backend that serves iPhones: an iPhone's name and iOS version pick what streams its screen (ADR 0136), and only that backend can read them. */
  readonly readPhoneFacts: (read: (udid: string) => Promise<PhoneFacts>) => void;
  /** why: the Camera warning of the iPhones the given reader lists, over the screen programs, which are the platform's. */
  readonly cameraAdvisories: (
    attachedPhones: () => Promise<readonly AttachedPhone[]>,
  ) => Promise<readonly DriverAdvisory[]>;
  /** why: one `xcrun` command on one deadline. */
  readonly xcrun: (argv: readonly string[], timeoutMs: number) => Promise<ProcessOutcome>;
}

// why: the input is offered exactly when the screen capture is, because both are the one program.
export function createInputFor(
  options: IosDriverOptions,
  deviceRoot: string,
  ownedRoot: boolean,
): DeviceInputFactory | undefined {
  if (options.screenCapture === undefined) return undefined;
  return createIosDeviceInput({
    baseEnvironment: options.screenCapture.baseEnvironment,
    clock: options.clock,
    command: options.screenCapture.command,
    ...(ownedRoot ? { deviceSet: deviceRoot } : {}),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    launcher: options.screenCapture.launcher,
    processRunner: options.processRunner,
  });
}

export function configuredDeviceSet(options: IosDriverOptions): "simlock" | "default" {
  const configured = options.driverConfig["deviceSet"];
  if (configured === undefined || configured === "simlock") {
    if (simctlConfigOf(options.config).simulator?.headless === false)
      throw headlessNeedsDefaultSet("simlock");
    return "simlock";
  }
  if (configured !== "default") {
    throw new OwnedRootError(
      `Refusing the ios device set: drivers.ios.deviceSet must be "simlock" or "default", but it is ${JSON.stringify(configured)}`,
      "invalid-device-set",
      typeof configured === "string" ? configured : JSON.stringify(configured),
      "ios",
    );
  }
  if (options.driverConfig["deviceRoot"] !== undefined) {
    throw new OwnedRootError(
      `Refusing the ios device set: drivers.ios.deviceRoot names Simlock's own set, but drivers.ios.deviceSet is "default". Remove one of them.`,
      "invalid-device-set",
      configured,
      "ios",
    );
  }
  return "default";
}

export function xcodeDeviceSetPath(options: IosDriverOptions): string {
  return join(options.coreSimulatorRoot ?? ".", "Devices");
}

export function configuredDeviceRoot(options: IosDriverOptions): string {
  const configured = options.driverConfig["deviceRoot"];

  if (configured !== undefined && typeof configured !== "string") {
    // why: A `deviceRoot` that is not a usable path refuses this platform's *configuration*,
    // which costs iOS and nothing else -- the same as every other refusal here. It is not
    // a daemon-fatal error: `"deviceRoot": true` and `"deviceRoot": "devices/ios"` are one
    // keystroke apart, and killing the process over the first would take Android down with
    // it and leave the reason unreachable, since `doctor` -- where the CLI reference promises
    // it appears -- needs a daemon to answer. `not-absolute` is the vocabulary term the
    // docs already publish for "this names no usable directory"; nothing new is invented.
    throw new OwnedRootError(
      `Refusing the ios device root: drivers.ios.deviceRoot must be an absolute path, but it is the ${typeof configured} ${JSON.stringify(configured)}`,
      "not-absolute",
      String(configured),
      "ios",
    );
  }

  return configured ?? defaultIosDeviceRoot(options.simlockHome);
}

export function createScreenCaptureFor(
  options: IosDriverOptions,
  deviceRoot: string,
  ownsDeviceSet: boolean,
  phoneFacts: (udid: string) => Promise<PhoneFacts>,
): ScreenCapture | undefined {
  const capture = options.screenCapture;
  if (capture === undefined) return undefined;
  const { deviceCommand, usbCommand } = capture;
  return createIosScreenCapture({
    baseEnvironment: capture.baseEnvironment,
    clock: options.clock,
    command: capture.command,
    ...(deviceCommand === undefined ? {} : { deviceCommand }),
    phoneFacts,
    ...(usbCommand === undefined ? {} : { usbCommand }),
    ...(ownsDeviceSet ? { deviceSet: deviceRoot } : {}),
    filesystem: options.filesystem,
    launcher: capture.launcher,
    ...(capture.onLog === undefined ? {} : { onLog: capture.onLog }),
  });
}

export async function cameraAdvisoriesFor(
  options: IosDriverOptions,
  attachedPhones: () => Promise<readonly AttachedPhone[]>,
): Promise<readonly DriverAdvisory[]> {
  const { deviceCommand, usbCommand } = options.screenCapture ?? {};
  return cameraAdvisories({
    attachedPhones,
    clock: options.clock,
    ...(deviceCommand === undefined ? {} : { deviceCommand }),
    environment: options.screenCapture?.baseEnvironment ?? {},
    filesystem: options.filesystem,
    processRunner: options.processRunner,
    ...(usbCommand === undefined ? {} : { usbCommand }),
  });
}
