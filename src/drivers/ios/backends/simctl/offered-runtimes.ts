import type { ComponentOffer } from "../../../../driver-api/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import {
  goesByArchitecture,
  IOS_RUNTIME_ESTIMATE_BYTES,
  type PublishedRuntimes,
  type RunnableRuntimes,
} from "./published-runtimes.js";
import { IOS_RUNTIME_ASSET_ROOT } from "./runtime-images.js";
import { findInstalledRuntime, LATEST_COMPONENT, newestInstalledOf } from "./runtime-versions.js";
import type { SimctlCatalog } from "./simctl-parse.js";

/** why: the part of SimctlBackend (ADR 0063) that says which runtimes an install could fetch now (ADR 0148). */
export async function offeredRuntimes(options: {
  readonly loadCatalog: () => Promise<SimctlCatalog>;
  readonly published: Pick<PublishedRuntimes, "runnable">;
  readonly signal: AbortSignal;
}): Promise<ComponentOffer> {
  let runnable: RunnableRuntimes;
  try {
    runnable = await options.published.runnable(options.signal);
  } catch (error: unknown) {
    return {
      unavailable: {
        code: "tools-missing",
        reason: `Xcode did not say which iOS version it runs: ${errorMessage(error)}. Run \`simlock doctor\` to see what is missing.`,
      },
    };
  }
  const { sdkVersion } = runnable;
  if ("unreadable" in runnable) {
    return withoutList(await options.loadCatalog(), sdkVersion, runnable.unreadable);
  }
  const oldest = runnable.runtimes.at(-1);
  if (oldest === undefined) {
    return {
      unavailable: {
        code: "nothing-listed",
        reason: `Apple lists no iOS version that this Mac and its Xcode (iOS ${sdkVersion} SDK) can download and run. \`simlock component install ios latest\` still asks Xcode for its own version.`,
      },
    };
  }
  const catalog = await options.loadCatalog();
  return {
    components: runnable.runtimes.map(({ bytes, version }) => ({
      bytes,
      estimated: false,
      installed: findInstalledRuntime(catalog, version) !== undefined,
      version,
    })),
    notices: [
      byHand(
        `${goesByArchitecture(sdkVersion) ? "This Xcode does not download" : "This list has no"} iOS versions older than ${oldest.version}.`,
      ),
    ],
    path: IOS_RUNTIME_ASSET_ROOT,
  };
}

/** why: the SDK's version need not be a release Apple serves (its 26.3 runs 26.3.1), so the row that is sure to install is `latest`, under its real version once it is installed. */
function withoutList(
  catalog: SimctlCatalog,
  sdkVersion: string,
  unreadable: string,
): ComponentOffer {
  const installed = newestInstalledOf(catalog, sdkVersion);
  return {
    components: [
      {
        bytes: IOS_RUNTIME_ESTIMATE_BYTES,
        estimated: true,
        installed: installed !== undefined,
        version: installed?.version ?? LATEST_COMPONENT,
      },
    ],
    notices: [
      `Apple's list could not be read (${unreadable}), so only the newest version is here: the one that Xcode's iOS ${sdkVersion} SDK runs. Another version may still install by its number.`,
      byHand("Xcode does not download every older iOS version."),
    ],
    path: IOS_RUNTIME_ASSET_ROOT,
  };
}

function byHand(what: string): string {
  // why: Apple has iOS 16.0 and later as disk images, which `simctl` adds; an older one is an installer package for older Macs.
  return `${what} Look for one on Apple's developer site, https://developer.apple.com/download/all/. From iOS 16.0 on it is a disk image: add it with \`xcrun simctl runtime add <file>\`. Some need an older Xcode or macOS.`;
}
