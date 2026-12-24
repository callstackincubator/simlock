import type {
  BackendHost,
  BackendModule,
  MissingPrerequisite,
  PrerequisiteCheck,
} from "../../driver-api/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { AndroidServices } from "./services.js";
import { locateSdk, type SdkLocation } from "./sdk-paths.js";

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

async function missingAdb(host: BackendHost): Promise<readonly MissingPrerequisite[]> {
  return missingAdbOnly(
    await locateSdk(host.env, host.homeDirectory, host.filesystem, host.hostPlatform),
  );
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
