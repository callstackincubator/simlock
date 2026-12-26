import { join } from "node:path";

import {
  COMPONENT_REMOVAL_TIMEOUT_MS,
  DriverCrashError,
  LicenseNotAcceptedError,
  RuntimeMissingError,
  sameReceipt,
  type ComponentInstallProgress,
  type ComponentInstallResult,
  type ComponentReceipt,
  type DriverComponent,
  type InstalledComponent,
} from "../../../../driver-api/index.js";
import { isMissingPathError, type Filesystem } from "../../../../ports/filesystem/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { ProcessResult, ProcessRunner } from "../../../../ports/process/index.js";
import { runBoundedProcess, runInstallerProcess } from "../../../installer-process.js";
import { iniValues } from "./avd-config.js";
import type { SystemImage } from "./data.js";
import { avdBackendDefinition } from "./definition.js";
import { type DeviceProfile } from "../../device-profile-source.js";
import { apiRangeMisfit, fits, isAtdImage, misfitReason } from "../../image-fit.js";
import { type AndroidSdkPaths, packageRevision } from "../../sdk-paths.js";
import { runnableAbis, runsAbi } from "../../../../shared/android-abi/index.js";
import { errorMessage, withStop } from "../../../../shared/error-message/index.js";

// why: `sdkmanager --licenses` prompts once per outstanding license with a bare `y/N`. Answering
// more times than there are real licenses is harmless -- the extra `y`s land after the prompt
// loop has already exited and sdkmanager simply never reads them -- so this just needs to be
// comfortably above the largest real Android SDK license count rather than exact.
const LICENSE_ACCEPT_ANSWERS = 100;

export class AndroidLicenseNotAcceptedError extends LicenseNotAcceptedError {
  constructor(readonly packageName: string) {
    super("android", packageName);
    this.message =
      `sdkmanager refused to install ${packageName}: an Android SDK license is not accepted. ` +
      `Set "downloads.acceptAndroidLicenses": true in config to accept automatically, or run ` +
      `\`sdkmanager --licenses\` manually.`;
    this.name = "AndroidLicenseNotAcceptedError";
  }
}

/** why: `sdkmanager` has no package for the level: an input the SDK does not offer, not a crash. */
class AndroidPackageNotOfferedError extends RuntimeMissingError {
  constructor(level: string, packageName: string) {
    super("android", level, { downloadable: false });
    this.message = `Android ${level} has no system image to install: the Android SDK offers no package ${packageName}`;
    this.name = "AndroidPackageNotOfferedError";
  }
}

export interface SystemImagesOptions {
  readonly acceptAndroidLicenses: boolean;
  readonly clock: Clock;
  readonly deviceRoot: string;
  readonly filesystem: Filesystem;
  readonly hostAbi: string;
  readonly legacyAvdHome: string;
  readonly processRunner: ProcessRunner;
  readonly sdk: Pick<AndroidSdkPaths, "adb" | "emulator" | "root" | "sdkmanager">;
}

/** why: the part of `AvdBackend` (ADR 0063) that owns no state and reads the SDK's system images and tool packages, and installs and uninstalls them through `sdkmanager`. */
export class SystemImages {
  readonly #acceptAndroidLicenses: boolean;
  readonly #clock: Clock;
  readonly #deviceRoot: string;
  readonly #filesystem: Filesystem;
  readonly #hostAbi: string;
  readonly #legacyAvdHome: string;
  readonly #processRunner: ProcessRunner;
  readonly #sdk: SystemImagesOptions["sdk"];

  constructor(options: SystemImagesOptions) {
    this.#acceptAndroidLicenses = options.acceptAndroidLicenses;
    this.#clock = options.clock;
    this.#deviceRoot = options.deviceRoot;
    this.#filesystem = options.filesystem;
    this.#hostAbi = options.hostAbi;
    this.#legacyAvdHome = options.legacyAvdHome;
    this.#processRunner = options.processRunner;
    this.#sdk = options.sdk;
  }

  // fallow-ignore-next-line complexity -- one refusal builder: each branch is one message the spec lists.
  noFittingImage(
    profile: DeviceProfile,
    images: readonly SystemImage[],
    level: string | undefined,
    imageTag?: string,
  ): RuntimeMissingError {
    const atLevel = level === undefined ? images : images.filter((i) => i.apiLevel === level);
    const considered = this.runnable(atLevel);
    const where = level === undefined ? "" : ` at Android ${level}`;
    const tagged = imageTag === undefined ? [] : considered.filter((i) => i.tag === imageTag);
    const fittingAtd = considered.filter((i) => isAtdImage(i) && fits(profile, i));
    const downloadable =
      level !== undefined &&
      imageTag === undefined &&
      considered.every(isAtdImage) &&
      fits(profile, { apiLevel: level, tag: "google_apis", tags: ["google_apis"] });
    const error = downloadable
      ? new RuntimeMissingError("android", level, { component: level })
      : new RuntimeMissingError("android", level ?? "default", { downloadable: false });
    let reason: string;
    if (imageTag !== undefined) {
      const why = misfitReason(profile, tagged);
      reason = `the ${imageTag} image does not fit it${why === undefined ? "" : `: ${why}`}`;
    } else if (fittingAtd.length > 0) {
      const tags = [...new Set(fittingAtd.map((i) => i.tag))].sort().join(", ");
      reason = `only automated test device images (${tags}) do; name one with --image-tag`;
    } else if (images.length === 0) {
      reason = "no system image is installed";
    } else if (considered.length === 0) {
      reason =
        (level === undefined ? undefined : apiRangeMisfit(profile, level)) ??
        this.#builtForAnotherCpu(images, level) ??
        `Android ${level} is not installed`;
    } else {
      reason = misfitReason(profile, considered) ?? "none of the installed images fit it";
    }
    error.message = `No installed system image fits ${profile.name}${where}: ${reason}`;
    return error;
  }

  /** why: a named tag with no image this machine can run; an image of it built for another CPU is said, since the operator sees it on disk. */
  imageTagMissing(
    images: readonly SystemImage[],
    level: string | undefined,
    imageTag: string,
  ): AndroidImageTagMissingError {
    const tagged = images.filter((image) => image.tag === imageTag);
    return new AndroidImageTagMissingError(
      level ?? "default",
      imageTag,
      this.#builtForAnotherCpu(tagged, level),
    );
  }

  /** why: undefined unless every image at the level, by the spelling a request selects, is for another CPU. It names CPU types and no package, since the SDK may not offer the level for this CPU. */
  #builtForAnotherCpu(
    images: readonly SystemImage[],
    requested: string | undefined,
  ): string | undefined {
    const level = zeroMinorFallback(
      requested,
      images.map((image) => image.apiLevel),
    );
    const atLevel = images.filter((image) => level === undefined || image.apiLevel === level);
    if (atLevel.length === 0 || this.runnable(atLevel).length > 0) return undefined;
    const abis = [...new Set(atLevel.map((image) => image.abi))].sort().join(", ");
    const needed = runnableAbis(this.#hostAbi).join(" or ");
    return `the installed ones are built for another CPU (${abis}), and this machine needs ${needed} ones`;
  }

  async findComponent(component: string): Promise<InstalledComponent | undefined> {
    const image = this.#matchingImage(await this.#runnableImages(), component, undefined);
    return image === undefined ? undefined : this.#installedComponent(image);
  }

  /** why: an image this machine cannot run does not stand in for the one an install fetches. */
  async #runnableImages(): Promise<readonly SystemImage[]> {
    return this.runnable(await this.installedImages());
  }

  /** why: which of these levels an install would find there already, by the same match `findComponent` makes, with the SDK folder read once. */
  async installedAmong(levels: readonly string[]): Promise<ReadonlySet<string>> {
    const images = await this.#runnableImages();
    return new Set(
      levels.filter((level) => this.#matchingImage(images, level, undefined) !== undefined),
    );
  }

  /** why: `sdkmanager` keeps one file per accepted license; whether its text is still the current one is `sdkmanager`'s to say. `all` under `downloads.acceptAndroidLicenses`, where an install accepts them itself. */
  async acceptedLicences(): Promise<readonly string[] | "all"> {
    if (this.#acceptAndroidLicenses) return "all";
    try {
      return await this.#filesystem.readdir(`${this.#sdk.root}/licenses`);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return [];
      throw error;
    }
  }

  async installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult> {
    const packageName = systemImagePackage(component, "google_apis", this.#hostAbi);
    const before = await Promise.all(
      (await this.installedImages()).map(async (image) => this.#imageReceipt(image)),
    );
    await this.#installSystemImageOrThrow(component, packageName, options);

    const image = (await this.installedImages()).find(
      (candidate) =>
        systemImagePackage(candidate.apiLevel, candidate.tag, candidate.abi) === packageName,
    );
    if (image === undefined) {
      throw new DriverCrashError(
        `sdkmanager reported success but ${packageName} is still not installed`,
      );
    }
    const installed = await this.#installedComponent(image);
    const wasThere = before.some((receipt) => sameReceipt(receipt, installed.receipt));
    if (wasThere) return { ...installed, outcome: "already-installed" };
    const keptBytes = await this.#sizeOf(image);
    return {
      ...installed,
      outcome: "installed",
      ...(keptBytes === undefined ? {} : { keptBytes }),
    };
  }

  #sizeOf(image: SystemImage): Promise<number | undefined> {
    return this.#filesystem.directorySize(image.path).catch(() => undefined);
  }

  async listComponents(): Promise<readonly DriverComponent[]> {
    return (await this.listedImages()).map(({ image: _image, ...component }) => component);
  }

  async uninstall(packageName: string, options: { readonly signal: AbortSignal }): Promise<void> {
    const command = `${this.#sdk.sdkmanager} --uninstall ${packageName}`;
    let outcome;
    try {
      outcome = await runBoundedProcess(
        this.#processRunner,
        this.#clock,
        this.#sdk.sdkmanager,
        ["--uninstall", packageName],
        { signal: options.signal, timeoutMs: COMPONENT_REMOVAL_TIMEOUT_MS },
      );
    } catch (error: unknown) {
      throw new DriverCrashError(`${command} failed: ${errorMessage(error)}`);
    }
    if (outcome.timedOut) {
      throw new DriverCrashError(
        `${command} timed out after ${String(COMPONENT_REMOVAL_TIMEOUT_MS)}ms`,
      );
    }
    if (outcome.stopped) throw new DriverCrashError(`${command} was ended before it finished`);
    if (outcome.result.code !== 0) {
      throw new DriverCrashError(
        `${command} failed: ${outcome.result.stderr || outcome.result.stdout}`,
      );
    }
  }

  async listedImages(): Promise<(DriverComponent & { readonly image: SystemImage })[]> {
    const [images, foreignAvds] = await Promise.all([
      this.installedImages(),
      this.#foreignAvdImageDirectories(),
    ]);
    return Promise.all(
      images.map(async (image): Promise<DriverComponent & { readonly image: SystemImage }> => {
        const sizeBytes = await this.#sizeOf(image);
        const directories = [image.path, relativeImageDirectory(image)];
        return {
          ...(await this.#installedComponent(image)),
          image,
          foreignDevices: foreignAvds.filter((named) =>
            named.some((directory) => directories.includes(directory)),
          ).length,
          variant: `${image.tag}/${image.abi}`,
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
        };
      }),
    );
  }

  /**
   * why: For every AVD in the user's own AVD home, the image directories its `config.ini` names
   * (`image.sysdir.N`), without trailing slashes. Read-only (safety rule 1). A home or a
   * `config.ini` that does not exist names no image. Any other read failure rejects: a count that
   * silently left an AVD out would read as "nothing of the user's uses this image". A home that is
   * this driver's own root -- the daemon started from a lease's environment -- holds Simlock's
   * AVDs, which the registry counts, and none of the user's.
   */
  async #foreignAvdImageDirectories(): Promise<readonly (readonly string[])[]> {
    const home = this.#legacyAvdHome;
    if (home === this.#deviceRoot) return [];
    let entries: string[];
    try {
      entries = await this.#filesystem.readdir(home);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return [];
      throw error;
    }
    const avds = entries
      .filter((entry) => entry.endsWith(".ini"))
      .map(async (entry) => {
        const pointer = await this.#filesystem.readFile(join(home, entry));
        const avdPath =
          iniValues(pointer, /^path$/)[0] ?? join(home, `${entry.slice(0, -".ini".length)}.avd`);
        const config = await this.#readIfPresent(join(avdPath, "config.ini"));
        if (config === undefined) return [];
        return iniValues(config, /^image\.sysdir\.\d+$/).map((value) => value.replace(/\/+$/, ""));
      });
    return Promise.all(avds);
  }

  async #readIfPresent(path: string): Promise<string | undefined> {
    try {
      return await this.#filesystem.readFile(path);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return undefined;
      throw error;
    }
  }

  async #installedComponent(image: SystemImage): Promise<InstalledComponent> {
    return {
      receipt: await this.#imageReceipt(image),
      serves: { backend: avdBackendDefinition.id, osVersion: image.apiLevel },
      version: image.apiLevel,
    };
  }

  /**
   * why: The one function that builds this driver's receipt (ADR 0010 §5): the package, its
   * revision, and a stamp of the image's own `source.properties` -- which file it is and when it
   * was written -- so an image deleted and installed again at the same revision differs.
   */
  async #imageReceipt(image: SystemImage): Promise<ComponentReceipt> {
    let stamp = "";
    try {
      const stat = await this.#filesystem.stat(`${image.path}/source.properties`);
      stamp = `${stat.identity}@${String(stat.modifiedAtMs)}`;
    } catch {}
    return {
      package: systemImagePackage(image.apiLevel, image.tag, image.abi),
      revision: image.version,
      stamp,
    };
  }

  /**
   * why: Installs a system image, accepting Android SDK licenses first when `sdkmanager` refuses
   * on an unaccepted one and `acceptAndroidLicenses` allows it -- never otherwise: license
   * consent is independent of, and never implied by, download permission.
   */
  async #installSystemImageOrThrow(
    level: string,
    packageName: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<void> {
    const result = await this.#sdkmanager(["--install", packageName], options);
    if (result.code === 0 && !hasUnacceptedLicense(result)) {
      return;
    }
    if (!hasUnacceptedLicense(result)) {
      throw this.#installFailure(level, packageName, result);
    }
    if (!this.#acceptAndroidLicenses) {
      throw new AndroidLicenseNotAcceptedError(packageName);
    }

    await this.#acceptLicenses(options);

    const retry = await this.#sdkmanager(["--install", packageName], options);
    if (retry.code !== 0 || hasUnacceptedLicense(retry)) {
      throw this.#installFailure(
        level,
        packageName,
        retry,
        "still failed after accepting licenses",
      );
    }
  }

  #installFailure(
    level: string,
    packageName: string,
    result: ProcessResult,
    failed = "failed",
  ): Error {
    if (`${result.stdout}\n${result.stderr}`.includes(`Failed to find package '${packageName}'`)) {
      return new AndroidPackageNotOfferedError(level, packageName);
    }
    if (
      /An error occurred while preparing SDK package.*Error on ZipFile unknown archive/.test(
        result.stderr,
      )
    ) {
      return new DriverCrashError(
        `Downloading ${packageName} failed: ${withStop(result.stderr.trimStart())} Run the command again.`,
        { downloadFailed: true },
      );
    }
    return new DriverCrashError(
      `${this.#sdk.sdkmanager} --install ${packageName} ${failed}: ${(result.stderr || result.stdout).trimEnd()}`,
    );
  }

  async #acceptLicenses(options: {
    readonly onProgress: (progress: ComponentInstallProgress) => void;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const result = await this.#sdkmanager(["--licenses"], {
      ...options,
      // why: `sdkmanager --licenses` prompts once per outstanding license; answering more times
      // than there are real licenses is harmless (see `LICENSE_ACCEPT_ANSWERS`).
      input: "y\n".repeat(LICENSE_ACCEPT_ANSWERS),
    });
    if (result.code !== 0) {
      throw new DriverCrashError(
        `${this.#sdk.sdkmanager} --licenses failed: ${(result.stderr || result.stdout).trimEnd()}`,
      );
    }
  }

  async #sdkmanager(
    args: readonly string[],
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
      readonly input?: string;
    },
  ): Promise<ProcessResult> {
    let outcome;
    try {
      outcome = await runInstallerProcess(
        this.#processRunner,
        this.#clock,
        this.#sdk.sdkmanager,
        args,
        options,
      );
    } catch (error: unknown) {
      throw new DriverCrashError(
        `${this.#sdk.sdkmanager} ${args.join(" ")} failed: ` + `${errorMessage(error)}`,
      );
    }
    if (outcome.stopped) {
      throw new DriverCrashError(
        `${this.#sdk.sdkmanager} ${args.join(" ")} was ended before it finished`,
      );
    }
    return outcome.result;
  }

  async installedImages(): Promise<SystemImage[]> {
    const root = `${this.#sdk.root}/system-images`;
    if (!(await this.#filesystem.exists(root))) {
      return [];
    }

    const images: SystemImage[] = [];
    for (const apiDirectory of await this.#filesystem.readdir(root)) {
      const apiMatch = /^android-(.+)$/.exec(apiDirectory);
      if (apiMatch?.[1] === undefined) {
        continue;
      }
      const apiPath = `${root}/${apiDirectory}`;
      // why: A dot entry (`.DS_Store`, an editor's swap file) is never a tag or an ABI.
      for (const tag of (await this.#filesystem.readdir(apiPath)).filter(isVisibleEntry)) {
        const tagPath = `${apiPath}/${tag}`;
        for (const abi of (await this.#filesystem.readdir(tagPath)).filter(isVisibleEntry)) {
          const image = await installedImageAt(this.#filesystem, apiMatch[1], tag, abi, tagPath);
          if (image !== undefined) images.push(image);
        }
      }
    }
    return images;
  }

  /** why: only these serve a lease, stand in the catalog or count as installed (#2916); `installedImages` and the component list keep the rest, so an operator can see and remove them. */
  runnable(images: readonly SystemImage[]): SystemImage[] {
    return images.filter((image) => runsAbi(this.#hostAbi, image.abi));
  }

  /** why: of images this machine can run, one of its own ABI goes before a 32-bit one. */
  #matchingImage(
    images: readonly SystemImage[],
    apiLevel: string,
    imageTag: string | undefined,
  ): SystemImage | undefined {
    const matching = images.filter((image) => image.apiLevel === apiLevel);
    if (imageTag !== undefined) {
      const tagged = matching.filter((image) => image.tag === imageTag);
      return tagged.find((image) => image.abi === this.#hostAbi) ?? tagged[0];
    }
    const untagged = matching.filter((image) => !isAtdImage(image));
    return (
      untagged.find((image) => image.tag === "google_apis" && image.abi === this.#hostAbi) ??
      untagged.find((image) => image.abi === this.#hostAbi) ??
      untagged.find((image) => image.tag === "google_apis") ??
      untagged[0]
    );
  }

  async requireImage(
    profile: DeviceProfile,
    apiLevel: string,
    imageTag: string | undefined,
  ): Promise<SystemImage> {
    const images = await this.installedImages();
    const runnable = this.runnable(images);
    const image = this.#matchingImage(
      runnable.filter((candidate) => fits(profile, candidate)),
      apiLevel,
      imageTag,
    );
    if (image === undefined) {
      if (
        imageTag !== undefined &&
        !runnable.some((i) => i.apiLevel === apiLevel && i.tag === imageTag)
      ) {
        throw this.imageTagMissing(images, apiLevel, imageTag);
      }
      throw this.noFittingImage(profile, images, apiLevel, imageTag);
    }
    return image;
  }
}

/**
 * why: No image of the requested tag that this machine can run is installed for the API level. Never
 * downloadable: a component is an API level, not a tag, so `--allow-download` cannot supply it; the
 * operator installs it with `sdkmanager`.
 */
export class AndroidImageTagMissingError extends RuntimeMissingError {
  constructor(apiLevel: string, imageTag: string, reason?: string) {
    super("android", apiLevel, { downloadable: false });
    const where = apiLevel === "default" ? "any Android API level" : `Android API ${apiLevel}`;
    this.message =
      `No ${imageTag} system image is installed for ${where}` +
      (reason === undefined ? "" : `: ${reason}`);
  }
}

/** why: ADR 0015 §2 (#2489): a driver cannot import the contract, so this is a copy of `zeroMinorSpelling` that `zero-minor-parity.test.ts` holds equal. The SDK lists API 37 as `37.0`; a bare level no installed level spells literally selects its zero-minor spelling, and never `37.1`. */
export function zeroMinorFallback(
  requested: string | undefined,
  levels: readonly string[],
): string | undefined {
  if (requested === undefined || levels.includes(requested) || !/^\d+$/.test(requested)) {
    return requested;
  }
  const zeroMinor = `${requested}.0`;
  return levels.includes(zeroMinor) ? zeroMinor : requested;
}

export function installedApiLevels(images: readonly SystemImage[]): string[] {
  // why: a preview folder (`Baklava`) ranks by the highest level any of its images records, so an
  // image that records none cannot make the preview outrank a numeric level.
  const rank = new Map<string, string>();
  for (const image of images) {
    const level = /^\d/.test(image.apiLevel) ? image.apiLevel : image.sourceApiLevel;
    const current = rank.get(image.apiLevel);
    if (level !== undefined && (current === undefined || compareApiLevels(level, current) > 0)) {
      rank.set(image.apiLevel, level);
    }
  }
  return [...new Set(images.map((image) => image.apiLevel))].sort(
    (left, right) =>
      compareApiLevels(rank.get(left) ?? left, rank.get(right) ?? right) ||
      left.localeCompare(right),
  );
}

async function installedImageAt(
  filesystem: Filesystem,
  apiLevel: string,
  tag: string,
  abi: string,
  tagPath: string,
): Promise<SystemImage | undefined> {
  const path = `${tagPath}/${abi}`;
  // why: the SDK's package loader knows a folder by its `package.xml`, or by a legacy
  // `source.properties`; an interrupted download leaves only `.installer/`, which avdmanager
  // refuses and the next `--install` takes over, so that folder is no image.
  if (
    !(await hasPackageFile(filesystem, `${path}/source.properties`)) &&
    !(await hasPackageFile(filesystem, `${path}/package.xml`))
  ) {
    return undefined;
  }
  const properties = await readSourceProperties(filesystem, path);
  const sourceApiLevel = sourcePropertyValue(properties, "AndroidVersion.ApiLevel");
  return {
    abi,
    apiLevel,
    path,
    ...(sourceApiLevel === undefined ? {} : { sourceApiLevel }),
    tag,
    tags: systemImageTags(properties, tag),
    version: await systemImageVersion(filesystem, path),
  };
}

function isVisibleEntry(name: string): boolean {
  return !name.startsWith(".");
}

export function compareApiLevels(left: string, right: string): number {
  const numericDifference = Number(left) - Number(right);
  return Number.isNaN(numericDifference) || numericDifference === 0
    ? left.localeCompare(right)
    : numericDifference;
}

export function systemImagePackage(apiLevel: string, tag: string, abi: string): string {
  return `system-images;android-${apiLevel};${tag};${abi}`;
}

async function systemImageVersion(filesystem: Filesystem, imagePath: string): Promise<string> {
  return (await packageRevision(filesystem, imagePath)) ?? "unknown";
}

function relativeImageDirectory(image: SystemImage): string {
  return `system-images/android-${image.apiLevel}/${image.tag}/${image.abi}`;
}

async function readSourceProperties(
  filesystem: Filesystem,
  imagePath: string,
): Promise<string | undefined> {
  try {
    return await filesystem.readFile(`${imagePath}/source.properties`);
  } catch {
    return undefined;
  }
}

/**
 * why: absent means not there (`ENOENT`) or a stray file beside the ABI folders (`ENOTDIR`). Any
 * other failure counts the folder as an image: dropping it would send `component install` to
 * download it again, and rejecting would let one unreadable folder hide every Android image.
 */
async function hasPackageFile(filesystem: Filesystem, path: string): Promise<boolean> {
  try {
    await filesystem.stat(path);
    return true;
  } catch (error: unknown) {
    return !(isMissingPathError(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR");
  }
}

function sourcePropertyValue(properties: string | undefined, key: string): string | undefined {
  const value = properties
    ?.split(/\r?\n/)
    .find((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1)
    .trim();
  return value === undefined || value === "" ? undefined : value;
}

function systemImageTags(properties: string | undefined, folder: string): readonly string[] {
  const tags = (sourcePropertyValue(properties, "SystemImage.TagId") ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "");
  return tags.length > 0 ? tags : [folder];
}

/**
 * why: `sdkmanager --install` reports an unaccepted license in its output rather than through a
 * dedicated exit code, so this is a best-effort text match against sdkmanager's own wording
 * (e.g. `Warning: License for package ... not accepted.` /
 * `... licenses have not been accepted.`), checked across both streams since sdkmanager splits
 * its output between them across versions.
 */
function hasUnacceptedLicense(result: ProcessResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`;
  // why: Covers both documented sdkmanager phrasings: "License for package ... not accepted." and
  // "licenses have not been accepted." -- the latter has "been" between "not" and "accepted".
  return /licen[cs]e/i.test(combined) && /not (?:been )?accepted/i.test(combined);
}
