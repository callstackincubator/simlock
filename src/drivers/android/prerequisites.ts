import type {
  BackendHost,
  BackendModule,
  BackendPrerequisites,
  MissingPrerequisite,
  PrerequisiteCheck,
} from "../../driver-api/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { AndroidServices } from "./services.js";
import {
  adbPath,
  emulatorHelpLists,
  emulatorPath,
  locateSdk,
  type SdkLocation,
  sdkToolBin,
} from "./sdk-paths.js";

const SDKMANAGER_TIMEOUT_MS = 30_000;
const EMULATOR_HELP_TIMEOUT_MS = 30_000;
/** why: every flag `AndroidDriver` puts on each emulator launch; an emulator that does not list one exits at start (#1199). */
const REQUIRED_EMULATOR_FLAGS = [
  "-avd",
  "-port",
  "-no-snapshot-save",
  "-grpc",
  "-grpc-use-token",
] as const;
const COMMAND_LINE_TOOLS_PAGE = "https://developer.android.com/studio#command-line-tools-only";

interface AndroidPrerequisitesOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  /** why: the SDK's file names depend on the host (`adb.exe` on Windows), and a backend words its remedy for it; the daemon's `hostPlatform`, which a test sets apart from the machine it runs on. */
  readonly hostPlatform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
  /** why: I2: the ids the worker lists; only these backends' checks run, so a platform that is not running says "restart" once. */
  readonly listed: readonly string[];
  /** why: I15: the module list the worker runs over, so a module a build adds is checked, never the registry's list read from here. */
  readonly modules: readonly BackendModule<AndroidServices>[];
  /** why: I2: the `android` config section whole, which a backend reads its own key of. */
  readonly section: Readonly<Record<string, unknown>>;
}

/** why: I2 and X6: the platform's own check (adb) joined with each listed backend's, from the module list, so a new backend adds its check in its own folder; a listed backend that `coversPlatform` replaces the platform's. */
export function androidPrerequisites(options: AndroidPrerequisitesOptions): PrerequisiteCheck {
  const host: BackendHost = {
    env: options.env,
    filesystem: options.filesystem,
    homeDirectory: options.homeDirectory,
    hostPlatform: options.hostPlatform,
    processRunner: options.processRunner,
    section: options.section,
  };
  const listed = options.modules.filter((module) => options.listed.includes(module.definition.id));
  const covered = listed.some((module) => module.prerequisites?.coversPlatform === true);
  return {
    check: async () => {
      const found: MissingPrerequisite[] = covered ? [] : [...(await missingAdb(host))];
      for (const module of listed) found.push(...((await module.prerequisites?.check(host)) ?? []));
      return found;
    },
    platform: "android",
  };
}

/** why: the emulator backend's check: the whole SDK, with the emulator and a JDK for `sdkmanager`; it covers the platform's, which asks for adb alone. */
export const avdPrerequisites: BackendPrerequisites = {
  check: async (host) => missingAndroidSdk(host),
  coversPlatform: true,
};

async function missingAdb(host: BackendHost): Promise<readonly MissingPrerequisite[]> {
  return missingAdbOnly(
    await locateSdk(host.env, host.homeDirectory, host.filesystem, host.hostPlatform),
  );
}

async function missingAndroidSdk(host: BackendHost): Promise<readonly MissingPrerequisite[]> {
  const location = await locateSdk(
    host.env,
    host.homeDirectory,
    host.filesystem,
    host.hostPlatform,
  );
  if (location.kind === "absent") return [noSdkFinding(location.searched)];
  const root = location.kind === "complete" ? location.paths.root : location.root;
  return missingInSdk(host, root);
}

function missingAdbOnly(location: SdkLocation): readonly MissingPrerequisite[] {
  if (location.kind === "complete" || location.adbOnly !== undefined) return [];
  return [
    {
      message: `adb was not found in an Android SDK (searched: ${location.searched.join(", ")}) or on the PATH.`,
      prerequisite: "android-platform-tools",
      remedy:
        "Install Android's platform-tools and put `adb` on the PATH, or set ANDROID_HOME to an SDK that holds platform-tools/adb.",
    },
  ];
}

/** why: One finding, not one per tool: with no SDK at all, every tool is missing for the same reason. */
function noSdkFinding(searched: readonly string[]): MissingPrerequisite {
  return {
    message: `No Android SDK found; searched: ${searched.join(", ")}.`,
    prerequisite: "android-sdk",
    remedy:
      "Install Android Studio (https://developer.android.com/studio), or the command-line " +
      `tools (${COMMAND_LINE_TOOLS_PAGE}), and set ANDROID_HOME to the SDK directory.`,
  };
}

async function missingInSdk(
  options: BackendHost,
  root: string,
): Promise<readonly MissingPrerequisite[]> {
  const platform = options.hostPlatform;
  const missing: MissingPrerequisite[] = [];
  const tools = await sdkToolBin(root, options.filesystem, platform);
  if (tools === undefined) missing.push(missingCmdlineTools(root));
  const emulator = emulatorPath(root, platform);
  if (!(await options.filesystem.exists(emulator))) missing.push(missingEmulator(root));
  if (!(await options.filesystem.exists(adbPath(root, platform)))) {
    missing.push(missingPlatformTools(root));
  }
  if (tools !== undefined) {
    const jdk = await missingJdk(options.processRunner, tools.sdkmanager);
    if (jdk !== undefined) missing.push(jdk);
  }
  missing.push(...(await outdatedEmulatorIfInstalled(options.processRunner, emulator, missing)));
  return missing;
}

function missingCmdlineTools(root: string): MissingPrerequisite {
  return {
    message: `The Android SDK command-line tools (sdkmanager, avdmanager) are not in ${root}.`,
    prerequisite: "android-cmdline-tools",
    remedy:
      `Download the command-line tools from ${COMMAND_LINE_TOOLS_PAGE} and unpack them to ` +
      `${root}/cmdline-tools/latest; sdkmanager cannot install itself.`,
  };
}

function missingEmulator(root: string): MissingPrerequisite {
  return {
    message: `The Android emulator package is not installed in ${root}.`,
    prerequisite: "android-emulator",
    remedy: "Run `sdkmanager --install emulator`.",
  };
}

function missingPlatformTools(root: string): MissingPrerequisite {
  return {
    message: `The Android platform-tools package (adb) is not installed in ${root}.`,
    prerequisite: "android-platform-tools",
    remedy: "Run `sdkmanager --install platform-tools`.",
  };
}

async function outdatedEmulatorIfInstalled(
  processRunner: ProcessRunner,
  emulator: string,
  missing: readonly MissingPrerequisite[],
): Promise<MissingPrerequisite[]> {
  if (missing.some((found) => found.prerequisite === "android-emulator")) return [];
  const outdated = await outdatedEmulator(processRunner, emulator);
  return outdated === undefined ? [] : [outdated];
}

async function outdatedEmulator(
  processRunner: ProcessRunner,
  emulator: string,
): Promise<MissingPrerequisite | undefined> {
  const result = await processRunner.run(emulator, ["-help"], {
    timeoutMs: EMULATOR_HELP_TIMEOUT_MS,
  });
  // why: some emulators print their usage to stderr.
  const usage = `${result.stdout}\n${result.stderr}`;
  const unsupported = REQUIRED_EMULATOR_FLAGS.filter((flag) => !emulatorHelpLists(usage, flag));
  if (unsupported.length === 0) return undefined;
  return {
    message: `The installed Android emulator does not accept ${unsupported.join(", ")}, which Simlock passes on every launch.`,
    prerequisite: "android-emulator",
    remedy: "Run `sdkmanager --install emulator`.",
  };
}

/**
 * why: `sdkmanager` is a Java program, so a failing `--version` is how a missing or unusable JDK
 * shows. A run the timeout ended (`null` exit code) says nothing about the JDK and rejects.
 */
async function missingJdk(
  processRunner: ProcessRunner,
  sdkmanager: string,
): Promise<MissingPrerequisite | undefined> {
  const result = await processRunner.run(sdkmanager, ["--version"], {
    timeoutMs: SDKMANAGER_TIMEOUT_MS,
  });
  if (result.code === null) {
    throw new Error(`${sdkmanager} --version did not finish within ${SDKMANAGER_TIMEOUT_MS}ms`);
  }
  if (result.code === 0) return undefined;
  const firstLine = result.stderr
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();
  return {
    message: `sdkmanager cannot run${firstLine === undefined ? "" : `: ${firstLine}`}`,
    prerequisite: "android-jdk",
    remedy: "Install a JDK and set JAVA_HOME to it.",
  };
}
