import type {
  BackendHost,
  BackendPrerequisites,
  MissingPrerequisite,
} from "../../../../driver-api/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import {
  adbPath,
  emulatorHelpLists,
  emulatorPath,
  locateSdk,
  sdkToolBin,
} from "../../sdk-paths.js";

const SDKMANAGER_TIMEOUT_MS = 30_000;
const EMULATOR_HELP_TIMEOUT_MS = 30_000;
/** why: every flag the backend puts on each emulator launch; an emulator that does not list one exits at start (#1199). */
const REQUIRED_EMULATOR_FLAGS = [
  "-avd",
  "-port",
  "-no-snapshot-save",
  "-grpc",
  "-grpc-use-token",
] as const;
const COMMAND_LINE_TOOLS_PAGE = "https://developer.android.com/studio#command-line-tools-only";

/** why: the emulator backend's check: the whole SDK, with the emulator and a JDK for `sdkmanager`; it covers the platform's, which asks for adb alone. */
export const avdPrerequisites: BackendPrerequisites = {
  check: async (host) => missingAndroidSdk(host),
  coversPlatform: true,
};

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
export async function missingJdk(
  processRunner: ProcessRunner,
  sdkmanager: string,
  signal?: AbortSignal,
): Promise<MissingPrerequisite | undefined> {
  const result = await processRunner.run(sdkmanager, ["--version"], {
    ...(signal === undefined ? {} : { signal }),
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
