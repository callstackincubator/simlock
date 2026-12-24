import type { ComponentOffer, NoComponents } from "../../../../driver-api/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import { errorMessage, withStop } from "../../../../shared/error-message/index.js";
import { missingJdk } from "./prerequisites.js";
import {
  ANDROID_IMAGE_ESTIMATE_BYTES,
  type PublishedImage,
  type PublishedImages,
} from "./published-images.js";
import type { AndroidSdkPaths } from "../../sdk-paths.js";
import type { SystemImages } from "./system-images.js";

const ACCEPT_LICENSES =
  "Accept it with `sdkmanager --licenses`, or set `downloads.acceptAndroidLicenses` to true.";

const LICENSE_NOT_ACCEPTED: NoComponents = {
  code: "license-not-accepted",
  reason: `The Android SDK license is not accepted. ${ACCEPT_LICENSES}`,
};

interface OfferedImagesOptions {
  readonly processRunner: ProcessRunner;
  readonly published: Pick<PublishedImages, "installSizes" | "releases">;
  readonly sdk: AndroidSdkPaths;
  readonly signal: AbortSignal;
  readonly systemImages: Pick<SystemImages, "acceptedLicences" | "installedAmong">;
}

/** why: the part of AvdBackend (ADR 0063) that says which API levels an install could fetch now (ADR 0148). */
export async function offeredImages(options: OfferedImagesOptions): Promise<ComponentOffer> {
  const { published, sdk, signal, systemImages } = options;
  const missing = await missingTools(options);
  if (missing !== undefined) return { unavailable: missing };
  const accepted = await systemImages.acceptedLicences();
  if (accepted.length === 0) return { unavailable: LICENSE_NOT_ACCEPTED };
  let releases: readonly PublishedImage[];
  try {
    releases = await published.releases(signal);
  } catch (error: unknown) {
    return {
      byName: { bytes: ANDROID_IMAGE_ESTIMATE_BYTES, path: sdk.root },
      unavailable: {
        code: "list-unreadable",
        reason: `Google's list of system images could not be read (${errorMessage(error)}). \`simlock component install android <API level>\` may still install a level by its number.`,
      },
    };
  }
  if (releases.length === 0) {
    return {
      unavailable: {
        code: "nothing-listed",
        reason: "Google lists no Android system image for this machine's CPU.",
      },
    };
  }
  const images = releases.filter(({ licence }) => accepted === "all" || accepted.includes(licence));
  if (images.length === 0) return { unavailable: LICENSE_NOT_ACCEPTED };
  const levels = images.map(({ level }) => level);
  const [sizes, installed] = await Promise.all([
    published.installSizes(images, signal),
    systemImages.installedAmong(levels),
  ]);
  const refused = releases.filter((image) => !images.includes(image)).map(({ level }) => level);
  return {
    components: sizes.map((size, index) => {
      const version = levels[index] ?? "";
      return { ...size, installed: installed.has(version), version };
    }),
    notices:
      refused.length === 0
        ? []
        : [
            `Left out, because their Android SDK license is not accepted: ${refused.join(", ")}. ${ACCEPT_LICENSES}`,
          ],
    path: sdk.root,
  };
}

async function missingTools({
  processRunner,
  sdk,
  signal,
}: OfferedImagesOptions): Promise<NoComponents | undefined> {
  if (sdk.partial === true) {
    return {
      code: "tools-missing",
      reason:
        "The Android SDK lacks its emulator or its command-line tools. Run `simlock doctor` to see which.",
    };
  }
  // why: a check that could not finish says nothing about the JDK, and the install itself will.
  const jdk = await missingJdk(processRunner, sdk.sdkmanager, signal).catch(() => undefined);
  signal.throwIfAborted();
  return jdk === undefined
    ? undefined
    : { code: "tools-missing", reason: `${withStop(jdk.message)} ${jdk.remedy}` };
}
