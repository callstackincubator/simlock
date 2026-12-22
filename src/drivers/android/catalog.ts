import {
  AVD_BACKEND,
  DriverCrashError,
  type DriverCatalogEntry,
  type DriverCatalogImage,
  type DriverModelDetail,
  type ExactDeviceRequest,
  type DeviceClass,
  type VirtualSpec,
} from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { SystemImage } from "./data.js";
import {
  AvdmanagerDeviceList,
  BuiltinDeviceProfileSource,
  DeviceProfileRegistry,
  hiddenUserProfiles,
  UserDeviceProfileSource,
  type DeviceProfile,
  type DeviceProfileSource,
  type DeviceProfileSourceDiagnostic,
  type HiddenUserProfile,
} from "./device-profile-source.js";
import { fits, isAtdImage } from "./image-fit.js";
import { LibraryDeviceProfileSource } from "./profiles/index.js";
import { SdkDeviceDefinitions } from "./sdk-device-definitions.js";
import {
  AndroidImageTagMissingError,
  compareApiLevels,
  installedApiLevels,
  type SystemImages,
} from "./system-images.js";

/**
 * why: ADR 0015 §4: the models Simlock tries for each class on Android when the operator names none
 * first, newest first. Medium Tablet is Android's only `tablet`; Android has no `vision` list.
 */
export const ANDROID_DEFAULT_MODELS: Readonly<Partial<Record<DeviceClass, readonly string[]>>> = {
  auto: ["Automotive (1080p landscape)", "Automotive (1024p landscape)"],
  desktop: ["Medium Desktop", "Large Desktop"],
  phone: ["Pixel 9", "Pixel 8", "Pixel 7", "Pixel 6", "Medium Phone"],
  tablet: ["Medium Tablet"],
  tv: ["Television (1080p)", "Television (4K)"],
  watch: ["Wear OS Large Round", "Wear OS Small Round"],
};

/** why: the fields of the driver's options that say where `devices.xml` is and how to read it. */
export interface ProfileSourceInputs {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
}

export interface CatalogOptions extends ProfileSourceInputs {
  readonly avdmanager: string;
  readonly clock: Clock;
  /** why: the environment every scoped call carries; an unscoped `avdmanager` would read the user's `~/.android`. */
  readonly avdmanagerEnv: () => NodeJS.ProcessEnv;
  readonly deviceProfileSources?: readonly DeviceProfileSource[] | undefined;
  readonly onDiagnostic: ((diagnostic: DeviceProfileSourceDiagnostic) => void) | undefined;
  readonly processRunner: ProcessRunner;
  readonly sdkRoot: string;
  readonly systemImages: Pick<SystemImages, "builtForHost" | "installedImages" | "noFittingImage">;
}

/** why: the part of AndroidDriver (ADR 0063) that owns the profile registry, the resolved-profile cache `resolveSpec` writes and the kept `avdmanager list device` answer. */
export class Catalog {
  readonly #avdmanager: string;
  readonly #avdmanagerDevices: AvdmanagerDeviceList;
  readonly #sdkDefinitions: SdkDeviceDefinitions;
  readonly #deviceProfiles: DeviceProfileRegistry;
  readonly #profileSources: ReturnType<typeof defaultDeviceProfileSources> | undefined;
  readonly #resolvedProfiles = new Map<string, DeviceProfile>();
  readonly #systemImages: CatalogOptions["systemImages"];

  constructor(options: CatalogOptions) {
    this.#avdmanager = options.avdmanager;
    this.#sdkDefinitions = new SdkDeviceDefinitions(
      options.filesystem,
      options.clock,
      options.avdmanager,
    );
    this.#systemImages = options.systemImages;
    this.#avdmanagerDevices = new AvdmanagerDeviceList({
      avdmanager: options.avdmanager,
      devicesXmlPath: userDevicesXmlPath(options),
      env: options.avdmanagerEnv,
      filesystem: options.filesystem,
      processRunner: options.processRunner,
      sdkRoot: options.sdkRoot,
    });
    const defaults =
      options.deviceProfileSources === undefined
        ? defaultDeviceProfileSources(options, this.#avdmanagerDevices, options.onDiagnostic)
        : undefined;
    this.#profileSources = defaults;
    this.#deviceProfiles = new DeviceProfileRegistry(
      options.deviceProfileSources ??
        (defaults === undefined ? [] : [defaults.library, defaults.builtin, defaults.user]),
    );
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    const profile = await this.#deviceProfiles.resolve(request.model);
    const images = await this.#systemImages.installedImages();
    if (request.imageTag !== undefined) {
      const candidates =
        request.defaultTag === true ? this.#systemImages.builtForHost(images) : images;
      const apiLevel = this.#taggedApiLevel(
        profile,
        candidates,
        request.imageTag,
        request.osVersion,
      );
      this.#resolvedProfiles.set(profile.name.toLocaleLowerCase(), profile);
      return {
        backend: AVD_BACKEND,
        imageTag: request.imageTag,
        model: profile.name,
        osVersion: apiLevel,
        physical: false,
        platform: "android",
      };
    }

    const levels = fittingApiLevels(
      profile,
      images.filter((image) => !isAtdImage(image)),
    );
    const apiLevel = zeroMinorFallback(request.osVersion, levels) ?? levels.at(-1);
    if (apiLevel === undefined || !levels.includes(apiLevel)) {
      throw this.#systemImages.noFittingImage(profile, images, request.osVersion);
    }

    this.#resolvedProfiles.set(profile.name.toLocaleLowerCase(), profile);
    return {
      backend: AVD_BACKEND,
      model: profile.name,
      osVersion: apiLevel,
      physical: false,
      platform: "android",
    };
  }

  async listCatalog(): Promise<DriverCatalogEntry> {
    const [{ catalog, modelProfiles }, images, deprecation] = await Promise.all([
      this.#deviceProfiles.catalogWithProfiles(),
      this.#systemImages.installedImages(),
      this.#sdkDefinitions.deprecation(),
    ]);
    const { customModels, modelAliases, modelClasses, models } = catalog;
    const runtimes = installedApiLevels(images);
    const tagOnlyRuntimes = Object.fromEntries(
      models.flatMap((model) => {
        const profile = modelProfiles.get(model);
        const levels = profile === undefined ? [] : tagOnlyApiLevels(profile, images);
        return levels.length === 0 ? [] : [[model, levels]];
      }),
    );
    return {
      ...(customModels.length === 0 ? {} : { customModels: [...customModels] }),
      defaultRuntime: runtimes.at(-1),
      images: images
        .map((image) => ({ abi: image.abi, runtime: image.apiLevel, tag: image.tag }))
        .sort(compareCatalogImages),
      modelAliases,
      modelClasses,
      modelDetails: Object.fromEntries(
        models.flatMap((model) => {
          const profile = modelProfiles.get(model);
          const detail = profile === undefined ? undefined : modelDetail(profile, deprecation);
          return detail === undefined ? [] : [[model, detail]];
        }),
      ),
      modelRuntimes: Object.fromEntries(
        models.map((model) => {
          const profile = modelProfiles.get(model);
          return [model, profile === undefined ? [] : fittingApiLevels(profile, images)];
        }),
      ),
      models: [...models],
      runtimes,
      ...(Object.keys(tagOnlyRuntimes).length === 0 ? {} : { tagOnlyRuntimes }),
    };
  }

  /** why: the profile `resolveSpec` chose for this model name, else the one the registry resolves now. */
  async profileFor(model: string): Promise<DeviceProfile> {
    return (
      this.#resolvedProfiles.get(model.toLocaleLowerCase()) ?? this.#deviceProfiles.resolve(model)
    );
  }

  async defaultAvdmanagerDeviceId(): Promise<string> {
    const [first] = await this.#avdmanagerDevices.read();
    if (first === undefined) {
      throw new DriverCrashError(
        `${this.#avdmanager} list device reported no built-in device profiles`,
      );
    }
    return first.id;
  }

  /** why: only the default sources can shadow one another; a caller's own sources have no library or user half. */
  async hiddenProfiles(): Promise<readonly HiddenUserProfile[]> {
    if (this.#profileSources === undefined) return [];
    return hiddenUserProfiles(this.#profileSources.library, this.#profileSources.user);
  }

  #taggedApiLevel(
    profile: DeviceProfile,
    images: readonly SystemImage[],
    imageTag: string,
    requested: string | undefined,
  ): string {
    const ofTag = images.filter((image) => image.tag === imageTag);
    const wanted = zeroMinorFallback(
      requested,
      ofTag.map((image) => image.apiLevel),
    );
    const tagged = ofTag.filter((image) => wanted === undefined || image.apiLevel === wanted);
    if (tagged.length === 0) {
      throw new AndroidImageTagMissingError(requested ?? "default", imageTag);
    }
    const levels = fittingApiLevels(profile, tagged);
    const apiLevel = wanted ?? levels.at(-1);
    if (apiLevel === undefined || !levels.includes(apiLevel)) {
      throw this.#systemImages.noFittingImage(profile, images, requested, imageTag);
    }
    return apiLevel;
  }
}

/**
 * why: a library profile is a copy of the SDK definition with its id, and a built-in one is that
 * definition, so both take `legacy` from the definition's `deprecated` attribute. A custom profile
 * keeps the id `avdmanager` lists for it but has no SDK definition, so no `legacy`; a devices.xml
 * profile `avdmanager` never listed has no id at all, so no entry.
 */
function modelDetail(
  profile: DeviceProfile,
  deprecation: ReadonlyMap<string, boolean> | undefined,
): DriverModelDetail | undefined {
  if (profile.kind === "properties") return undefined;
  const id = profile.kind === "library" ? profile.id : profile.avdmanagerId;
  const legacy = profile.kind === "builtin" && profile.custom ? undefined : deprecation?.get(id);
  return legacy === undefined ? { id } : { id, legacy };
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

function fittingApiLevels(profile: DeviceProfile, images: readonly SystemImage[]): string[] {
  return installedApiLevels(images.filter((image) => fits(profile, image)));
}

/** why: the levels where every image that fits the profile is an automated test device image, which a lease naming no tag never takes (ADR 0118). */
function tagOnlyApiLevels(profile: DeviceProfile, images: readonly SystemImage[]): string[] {
  const fitting = images.filter((image) => fits(profile, image));
  return installedApiLevels(fitting).filter((level) =>
    fitting.filter((image) => image.apiLevel === level).every(isAtdImage),
  );
}

function compareCatalogImages(left: DriverCatalogImage, right: DriverCatalogImage): number {
  return (
    compareApiLevels(left.runtime, right.runtime) ||
    left.tag.localeCompare(right.tag) ||
    left.abi.localeCompare(right.abi)
  );
}

/**
 * why: `devices.xml` is found the way `avdmanager` finds it: `ANDROID_USER_HOME`, else
 * `ANDROID_PREFS_ROOT/.android`, else `ANDROID_SDK_HOME/.android`, else `~/.android`. Not
 * `ANDROID_AVD_HOME`, which only relocates created AVDs.
 */
function userDevicesXmlPath(options: ProfileSourceInputs): string {
  const { ANDROID_PREFS_ROOT, ANDROID_SDK_HOME, ANDROID_USER_HOME } = options.env;
  return ANDROID_USER_HOME !== undefined
    ? `${ANDROID_USER_HOME}/devices.xml`
    : `${ANDROID_PREFS_ROOT ?? ANDROID_SDK_HOME ?? options.homeDirectory}/.android/devices.xml`;
}

function defaultDeviceProfileSources(
  options: ProfileSourceInputs,
  avdmanagerDevices: AvdmanagerDeviceList,
  onDiagnostic: ((diagnostic: DeviceProfileSourceDiagnostic) => void) | undefined,
): {
  readonly library: DeviceProfileSource;
  readonly builtin: DeviceProfileSource;
  readonly user: DeviceProfileSource;
} {
  return {
    library: new LibraryDeviceProfileSource(),
    builtin: new BuiltinDeviceProfileSource(avdmanagerDevices),
    user: new UserDeviceProfileSource(
      userDevicesXmlPath(options),
      options.filesystem,
      onDiagnostic,
    ),
  };
}
