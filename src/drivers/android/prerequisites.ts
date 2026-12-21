import type { MissingPrerequisite, PrerequisiteCheck } from "../../driver-api/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { androidBackendModules } from "./modules.js";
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
  /** why: emulators need the whole SDK; a worker that lists no `avd` (Redroid, phones) needs only adb, as driver discovery's `adbOnly` start does (#2399). Defaults to `true`. */
  readonly emulators?: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  /** why: the SDK's file names depend on the host (`adb.exe` on Windows); injected so either can be tested anywhere. */
  readonly platform?: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
  /** why: I13: the backends the worker lists, and the `android` config section whole (a backend reads `section[<its id>]`); each listed module's findings join the platform's one check, so a platform that is not running says "restart" once. */
  readonly backends?: {
    /** why: the host the engine's remedy is worded for; the daemon's `hostPlatform`, which a test sets apart from the machine it runs on, so it is not `platform` (the SDK's file names). */
    readonly hostPlatform: NodeJS.Platform;
    readonly listed: readonly string[];
    readonly section: Readonly<Record<string, unknown>>;
  };
}

export function androidPrerequisites(options: AndroidPrerequisitesOptions): PrerequisiteCheck {
  return {
    check: async () => [
      ...(await missingAndroidPrerequisites(options)),
      ...(await missingBackendPrerequisites(options)),
    ],
    platform: "android",
  };
}

/** why: what each listed backend module asks of the host, read from the module list, so a new backend adds its check in its own folder. */
async function missingBackendPrerequisites(
  options: AndroidPrerequisitesOptions,
): Promise<readonly MissingPrerequisite[]> {
  const found: MissingPrerequisite[] = [];
  for (const module of androidBackendModules) {
    if (!(options.backends?.listed ?? []).includes(module.definition.id)) continue;
    const own = options.backends?.section[module.definition.id];
    found.push(
      ...((await module.prerequisites?.check({
        env: options.env,
        filesystem: options.filesystem,
        homeDirectory: options.homeDirectory,
        hostPlatform: options.backends?.hostPlatform ?? options.platform ?? process.platform,
        processRunner: options.processRunner,
        section: typeof own === "object" && own !== null ? (own as Record<string, unknown>) : {},
      })) ?? []),
    );
  }
  return found;
}

async function missingAndroidPrerequisites(
  options: AndroidPrerequisitesOptions,
): Promise<readonly MissingPrerequisite[]> {
  const platform = options.platform ?? process.platform;
  const location = await locateSdk(
    options.env,
    options.homeDirectory,
    options.filesystem,
    platform,
  );
  if (options.emulators === false) return missingAdbOnly(location);
  if (location.kind === "absent") return [noSdkFinding(location.searched)];
  const root = location.kind === "complete" ? location.paths.root : location.root;
  return missingInSdk(options, root, platform);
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
  options: AndroidPrerequisitesOptions,
  root: string,
  platform: NodeJS.Platform,
): Promise<readonly MissingPrerequisite[]> {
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
