import { dirname } from "node:path";

import type { DriverToolVersion } from "../../driver-api/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";

/**
 * why: Where each Android SDK tool lives. Driver discovery and the `doctor` prerequisite check both
 * ask this file, so the two can never disagree about whether a tool is there (architecture
 * rule 10).
 */
export interface AndroidSdkPaths {
  readonly adb: string;
  readonly avdmanager: string;
  readonly emulator: string;
  readonly root: string;
  readonly sdkmanager: string;
  /** why: ADR 0102 §1: set when only adb was found, so the phones are served and the `avd` backend is rejected; the other paths are where the tools would be and nothing runs them. */
  readonly partial?: true;
}

/**
 * why: The SDK's command-line tools are `.bat` scripts on Windows and its binaries `.exe`; a path
 * without the extension is not a file there, so a complete SDK would read as missing every tool.
 */
export function withWindowsExtension(
  path: string,
  platform: NodeJS.Platform,
  extension: ".bat" | ".exe",
): string {
  return platform === "win32" ? `${path}${extension}` : path;
}

/** why: Android Studio installs the SDK under `%LOCALAPPDATA%` on Windows, so a machine with no `ANDROID_HOME` still finds it there. */
function defaultSdkRoot(
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "win32") return `${homeDirectory}/Library/Android/sdk`;
  const localAppData = env.LOCALAPPDATA;
  return localAppData === undefined || localAppData === ""
    ? `${homeDirectory}/AppData/Local/Android/Sdk`
    : `${localAppData}/Android/Sdk`;
}

function sdkSearchRoots(
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  platform: NodeJS.Platform,
): string[] {
  return [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    defaultSdkRoot(env, homeDirectory, platform),
  ].filter((root): root is string => root !== undefined && root !== "");
}

/**
 * why: Which SDK root is the SDK. `complete`: the first searched root holding every tool, the one
 * driver discovery runs. Otherwise `incomplete`: the first searched root that is a directory, the
 * one a prerequisite check reports on. Otherwise `absent`. Both discovery and the check ask this,
 * so a running driver's SDK is never the one reported as missing tools.
 */
export type SdkLocation =
  | { readonly kind: "complete"; readonly paths: AndroidSdkPaths }
  | {
      readonly kind: "incomplete";
      readonly root: string;
      readonly searched: readonly string[];
      /** why: the paths of a searched root that holds adb but lacks the emulator or the command-line tools, else of an adb on `PATH`; the phones need no more. */
      readonly adbOnly?: AndroidSdkPaths;
    }
  | {
      readonly kind: "absent";
      readonly searched: readonly string[];
      /** why: no SDK directory at all, but an adb on `PATH` serves the phones. */
      readonly adbOnly?: AndroidSdkPaths;
    };

export async function locateSdk(
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  filesystem: Filesystem,
  platform: NodeJS.Platform = process.platform,
): Promise<SdkLocation> {
  const searched = sdkSearchRoots(env, homeDirectory, platform);
  const directories: string[] = [];
  for (const root of searched) {
    if (await isDirectory(filesystem, root)) directories.push(root);
  }
  for (const root of directories) {
    const paths = await sdkPathsAt(root, filesystem, platform);
    if (paths !== undefined) return { kind: "complete", paths };
  }
  const first = directories[0];
  let adbOnly: AndroidSdkPaths | undefined;
  for (const root of directories) {
    if (await filesystem.exists(adbPath(root, platform))) {
      adbOnly = adbOnlyPaths(root, adbPath(root, platform), platform);
      break;
    }
  }
  // why: ADR 0102 §1, X23: adb is looked for under each SDK root's `platform-tools` first, then on `PATH`.
  adbOnly ??= await adbOnPath(env, filesystem, platform);
  const found = adbOnly === undefined ? {} : { adbOnly };
  if (first === undefined) return { kind: "absent", searched, ...found };
  return { kind: "incomplete", root: first, searched, ...found };
}

async function adbOnPath(
  env: Readonly<Record<string, string | undefined>>,
  filesystem: Filesystem,
  platform: NodeJS.Platform,
): Promise<AndroidSdkPaths | undefined> {
  const path = env.PATH ?? env.Path ?? "";
  for (const directory of path.split(platform === "win32" ? ";" : ":")) {
    if (directory === "") continue;
    const adb = withWindowsExtension(`${directory}/adb`, platform, ".exe");
    if (await filesystem.exists(adb)) {
      return adbOnlyPaths(directory.replace(/[\\/][^\\/]*$/, ""), adb, platform);
    }
  }
  return undefined;
}

function adbOnlyPaths(root: string, adb: string, platform: NodeJS.Platform): AndroidSdkPaths {
  const bin = `${root}/cmdline-tools/latest/bin`;
  return {
    adb,
    avdmanager: withWindowsExtension(`${bin}/avdmanager`, platform, ".bat"),
    emulator: emulatorPath(root, platform),
    partial: true,
    root,
    sdkmanager: withWindowsExtension(`${bin}/sdkmanager`, platform, ".bat"),
  };
}

async function isDirectory(filesystem: Filesystem, path: string): Promise<boolean> {
  try {
    return (await filesystem.stat(path)).kind === "directory";
  } catch {
    return false;
  }
}

export function emulatorPath(root: string, platform: NodeJS.Platform = process.platform): string {
  return withWindowsExtension(`${root}/emulator/emulator`, platform, ".exe");
}

export function adbPath(root: string, platform: NodeJS.Platform = process.platform): string {
  return withWindowsExtension(`${root}/platform-tools/adb`, platform, ".exe");
}

async function sdkPathsAt(
  root: string,
  filesystem: Filesystem,
  platform: NodeJS.Platform,
): Promise<AndroidSdkPaths | undefined> {
  const tools = await sdkToolBin(root, filesystem, platform);
  const emulator = emulatorPath(root, platform);
  const adb = adbPath(root, platform);
  if (
    tools === undefined ||
    !(await filesystem.exists(emulator)) ||
    !(await filesystem.exists(adb))
  ) {
    return undefined;
  }
  return { adb, emulator, root, ...tools };
}

/**
 * why: The newest `cmdline-tools/<version>/bin` holding both `avdmanager` and `sdkmanager`, or the
 * obsolete `tools/bin` when none does.
 */
export async function sdkToolBin(
  root: string,
  filesystem: Filesystem,
  platform: NodeJS.Platform = process.platform,
): Promise<Pick<AndroidSdkPaths, "avdmanager" | "sdkmanager"> | undefined> {
  const bins = [...(await commandLineToolBins(root, filesystem)), `${root}/tools/bin`];
  for (const bin of bins) {
    const avdmanager = withWindowsExtension(`${bin}/avdmanager`, platform, ".bat");
    const sdkmanager = withWindowsExtension(`${bin}/sdkmanager`, platform, ".bat");
    if ((await filesystem.exists(avdmanager)) && (await filesystem.exists(sdkmanager))) {
      return { avdmanager, sdkmanager };
    }
  }
  return undefined;
}

async function commandLineToolBins(root: string, filesystem: Filesystem): Promise<string[]> {
  const toolsRoot = `${root}/cmdline-tools`;
  if (!(await filesystem.exists(toolsRoot))) {
    return [];
  }

  const directories = await filesystem.readdir(toolsRoot);
  return directories
    .sort(compareCommandLineToolVersions)
    .reverse()
    .map((directory) => `${toolsRoot}/${directory}/bin`);
}

function compareCommandLineToolVersions(left: string, right: string): number {
  if (left === "latest") {
    return 1;
  }
  if (right === "latest") {
    return -1;
  }

  const leftSegments = left.split(".").map(Number);
  const rightSegments = right.split(".").map(Number);
  if (leftSegments.every(Number.isFinite) && rightSegments.every(Number.isFinite)) {
    const length = Math.max(leftSegments.length, rightSegments.length);
    for (let index = 0; index < length; index += 1) {
      const difference = (leftSegments[index] ?? 0) - (rightSegments[index] ?? 0);
      if (difference !== 0) {
        return difference;
      }
    }
  }

  return left.localeCompare(right);
}

/** why: `emulator -help` prints each option on its own line, so a flag counts as listed only at the start of a line, never inside another option's description. */
export function emulatorHelpLists(usage: string, flag: string): boolean {
  return new RegExp(`^\\s*${flag}(?:\\s|$)`, "m").test(usage);
}

/** why: the revision an SDK package's own `source.properties` names; `undefined` when it cannot be read or names none. */
export async function packageRevision(
  filesystem: Filesystem,
  packagePath: string,
): Promise<string | undefined> {
  try {
    const properties = await filesystem.readFile(`${packagePath}/source.properties`);
    const revision = properties
      .split(/\r?\n/)
      .find((line) => line.startsWith("Pkg.Revision="))
      ?.slice("Pkg.Revision=".length)
      .trim();
    return revision === "" ? undefined : revision;
  } catch {
    return undefined;
  }
}

/** why: the versions of the SDK's tools, which `doctor` shows whichever backends run. */
export async function sdkToolVersions(
  sdk: AndroidSdkPaths,
  filesystem: Filesystem,
): Promise<readonly DriverToolVersion[]> {
  const packages = [
    { name: "emulator", path: dirname(sdk.emulator) },
    { name: "platform-tools", path: dirname(sdk.adb) },
    {
      name: sdk.sdkmanager.includes("/cmdline-tools/") ? "cmdline-tools" : "tools",
      path: dirname(dirname(sdk.sdkmanager)),
    },
  ];
  const versions = await Promise.all(
    packages.map(async ({ name, path }) => {
      const version = await packageRevision(filesystem, path);
      return version === undefined ? undefined : { name, version };
    }),
  );
  return versions.filter((version) => version !== undefined);
}
