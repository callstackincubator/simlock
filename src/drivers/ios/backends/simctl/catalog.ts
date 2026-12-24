import {
  type ExactDeviceRequest,
  type DriverAdvisory,
  type DriverCatalogEntry,
  DriverCrashError,
  UnsupportedRequestOptionError,
  type DeviceClass,
  type VirtualSpec,
} from "../../../../driver-api/index.js";

import type { Clock } from "../../../../ports/clock/index.js";
import { Simctl } from "./simctl.js";

import { supportsPersistentSlim } from "./slim-boot.js";

import { iosRuntimeVersionFromId } from "./runtime-version.js";

import { checkExcept, type SimulatorSlimming } from "./slimming.js";
import { type DeviceType, type Runtime, type SimctlCatalog } from "./simctl-parse.js";
import { requireIosPlatform } from "./simulator-data.js";

import {
  LATEST_COMPONENT,
  IosDeviceTypeNotIosError,
  missingRuntime,
  IosUnknownModelError,
  IosVersionOutOfRangeError,
  IosRuntimeUnpairedError,
  findInstalledRuntime,
  findDeviceType,
  pairedInstalledRuntimes,
  findPairedRuntime,
  pairedVersions,
  isUnboundedMax,
  isVersionInRange,
  majorVersionString,
  newestRuntime,
  compareVersions,
  oldestRuntimeVersion,
} from "./runtime-versions.js";

const PRODUCT_FAMILY_CLASSES: ReadonlyMap<string | undefined, DeviceClass> = new Map([
  ["iPhone", "phone"],
  ["iPad", "tablet"],
  ["Apple Watch", "watch"],
  ["Apple TV", "tv"],
  ["Apple Vision", "vision"],
]);

function pairsWithIosRuntime(deviceType: DeviceType): boolean {
  const deviceClass = PRODUCT_FAMILY_CLASSES.get(deviceType.productFamily);
  return deviceClass === undefined || deviceClass === "phone" || deviceClass === "tablet";
}

export interface ResolvedIosSpec {
  readonly deviceType: DeviceType;
  readonly runtime: Runtime;
  readonly spec: VirtualSpec;
}

function specKey(spec: VirtualSpec): string {
  return `${spec.model.toLocaleLowerCase()}\u0000${spec.osVersion}`;
}

const KEPT_CATALOG_MS = 60_000;

interface SimulatorCatalogOptions {
  readonly clock: Clock;
  readonly simctl: Simctl;
  readonly slimByDefault: boolean;
  readonly slimming: SimulatorSlimming | undefined;
}

/** why: the part of SimctlBackend (ADR 0063) that resolves a requested model and OS version to an installed runtime and device type, lists the catalog, and reports the slim advisories. */
export class SimulatorCatalog {
  readonly #clock: Clock;
  #generation = 0;
  #kept: { readonly catalog: SimctlCatalog; readonly until: number } | undefined;
  readonly #resolvedSpecs = new Map<string, ResolvedIosSpec>();
  readonly #simctl: Simctl;
  readonly #slimByDefault: boolean;
  readonly #slimming: SimulatorSlimming | undefined;

  constructor(options: SimulatorCatalogOptions) {
    this.#clock = options.clock;
    this.#simctl = options.simctl;
    this.#slimByDefault = options.slimByDefault;
    this.#slimming = options.slimming;
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    requireIosPlatform(request.platform);
    if (request.imageTag !== undefined) {
      throw new UnsupportedRequestOptionError("ios", "imageTag");
    }
    checkExcept(request.except ?? [], this.#slimming);
    const kept = this.#keptCatalog();
    let spec: VirtualSpec;
    try {
      spec = this.#resolveIn(request, kept ?? (await this.#readCatalog()));
    } catch (error: unknown) {
      // why: a runtime Xcode installed since the answer was kept must not be refused, so a refusal is read again first.
      if (kept === undefined) throw error;
      spec = this.#resolveIn(request, await this.#readCatalog());
    }
    // why: The resolution cache (`specKey`) ignores the mode, so the mode is applied here, outside it.
    return request.mode === "slim" && this.#canSlim(spec) ? { ...spec, mode: "slim" } : spec;
  }

  #resolveIn(request: ExactDeviceRequest, catalog: SimctlCatalog): VirtualSpec {
    const deviceType = findDeviceType(catalog, request.model);

    if (deviceType === undefined) {
      throw new IosUnknownModelError(request.model);
    }

    return request.osVersion === undefined
      ? this.#resolveDefaultRuntime(deviceType, catalog)
      : this.#resolveExactRuntime(deviceType, request.osVersion, catalog);
  }

  #keptCatalog(): SimctlCatalog | undefined {
    return this.#kept !== undefined && this.#clock.now() < this.#kept.until
      ? this.#kept.catalog
      : undefined;
  }

  async #readCatalog(): Promise<SimctlCatalog> {
    const generation = this.#generation;
    const catalog = await this.#simctl.loadCatalog();
    // why: a read begun before `forgetCatalog` describes the host from before the install or removal, so it is not kept.
    if (generation === this.#generation) {
      this.#kept = { catalog, until: this.#clock.now() + KEPT_CATALOG_MS };
    }
    return catalog;
  }

  /** why: a runtime installed or removed through Simlock changes the catalog at once; the next read is of the host. */
  forgetCatalog(): void {
    this.#generation += 1;
    this.#kept = undefined;
  }

  #serving(): boolean {
    return this.#slimming !== undefined && this.#slimming.unavailable === undefined;
  }

  #canSlim(spec: VirtualSpec): boolean {
    const runtime = this.#resolvedSpecs.get(specKey(spec))?.runtime;
    return (
      this.#serving() &&
      runtime !== undefined &&
      supportsPersistentSlim(iosRuntimeVersionFromId(runtime.identifier))
    );
  }

  /**
   * why: Version requested explicitly: validated against the model's `[min, max]` pairing range
   * *before* anything else -- an out-of-range request can never be fixed by downloading, so it
   * is never reported as downloadable.
   */
  #resolveExactRuntime(
    deviceType: DeviceType,
    osVersion: string,
    catalog: SimctlCatalog,
  ): VirtualSpec {
    if (!isVersionInRange(osVersion, deviceType)) {
      throw new IosVersionOutOfRangeError(deviceType.name, osVersion, deviceType);
    }

    // why: Looked up among the runtimes the catalog lists for this model, so a listed pair always
    // resolves and an unlisted one never does (ADR 0008 §3). Any installed build of the version
    // that pairs will do: two builds can share a marketing version and pair differently.
    const paired = findPairedRuntime(catalog, deviceType, osVersion);
    if (paired !== undefined) {
      return this.#commitResolution(deviceType, paired);
    }
    // why: a watch, TV or Vision model's range counts versions of its own platform, so an iOS version inside it names no iOS runtime the model pairs with, and a download of one would never fix it.
    if (!pairsWithIosRuntime(deviceType)) {
      throw new IosDeviceTypeNotIosError(deviceType.name, osVersion);
    }
    // why: Installed but not paired: in the model's declared `[min, max]` range is necessary but not
    // sufficient, since `supportedDeviceTypeIds` is the authoritative source once a runtime is
    // on disk. Refused before committing, so a mismatch never reaches `simctl create`.
    if (findInstalledRuntime(catalog, osVersion) !== undefined) {
      throw new IosRuntimeUnpairedError(deviceType.name, osVersion);
    }

    throw missingRuntime(
      osVersion,
      `iOS ${osVersion} is not installed`,
      "pass --allow-download (or set downloads.policy) to download it",
      osVersion,
    );
  }

  #resolveDefaultRuntime(deviceType: DeviceType, catalog: SimctlCatalog): VirtualSpec {
    const paired = newestRuntime(pairedInstalledRuntimes(catalog, deviceType));
    if (paired !== undefined) {
      return this.#commitResolution(deviceType, paired);
    }

    // why: a watch, TV or Vision model pairs with a runtime of its own platform, which `component install ios` never installs, so its refusal names no component and no download.
    if (!pairsWithIosRuntime(deviceType)) {
      throw new IosDeviceTypeNotIosError(deviceType.name);
    }

    throw missingRuntime(
      "default",
      `No installed iOS runtime pairs with ${deviceType.name}`,
      "pass --allow-download (or set downloads.policy) to download a compatible runtime",
      isUnboundedMax(deviceType.maxRuntimeVersion)
        ? LATEST_COMPONENT
        : majorVersionString(deviceType.maxRuntimeVersion),
    );
  }

  #commitResolution(deviceType: DeviceType, runtime: Runtime): VirtualSpec {
    const spec: VirtualSpec = {
      model: deviceType.name,
      osVersion: runtime.version,
      physical: false,
      platform: "ios",
    };
    this.#resolvedSpecs.set(specKey(spec), { deviceType, runtime, spec });
    return spec;
  }

  async resolvedSpec(spec: VirtualSpec): Promise<ResolvedIosSpec> {
    const existing = this.#resolvedSpecs.get(specKey(spec));
    if (existing !== undefined) {
      return existing;
    }

    await this.resolveSpec(spec);
    const resolved = this.#resolvedSpecs.get(specKey(spec));
    if (resolved === undefined) {
      throw new DriverCrashError("simctl did not resolve the requested device specification");
    }

    return resolved;
  }

  /** why: a refusal of a range tells a model that pairs below the range from one that does not. */
  async oldestRuntime(model: string): Promise<string | undefined> {
    const deviceType = findDeviceType(this.#keptCatalog() ?? (await this.#readCatalog()), model);
    return deviceType === undefined || !pairsWithIosRuntime(deviceType)
      ? undefined
      : oldestRuntimeVersion(deviceType);
  }

  async listCatalog(options?: { readonly fresh?: boolean }): Promise<DriverCatalogEntry> {
    const catalog =
      (options?.fresh === true ? undefined : this.#keptCatalog()) ?? (await this.#readCatalog());
    const installedRuntimes = catalog.runtimes.filter((runtime) => runtime.isAvailable);
    const models = catalog.deviceTypes.map((deviceType) => deviceType.name);
    return {
      defaultRuntime: newestRuntime(installedRuntimes)?.version,
      // why: Keyed by name and paired through the device type `resolveSpec` would pick for that name,
      // so two device types that differ only in letter case both list the first one's runtimes.
      // A device type answers to its name only, in any letter case (`findDeviceType`).
      modelAliases: {},
      modelClasses: Object.fromEntries(
        catalog.deviceTypes.flatMap((deviceType) => {
          const deviceClass = PRODUCT_FAMILY_CLASSES.get(deviceType.productFamily);
          return deviceClass === undefined ? [] : [[deviceType.name, deviceClass]];
        }),
      ),
      modelDetails: Object.fromEntries(
        models.flatMap((model) => {
          const deviceType = findDeviceType(catalog, model);
          return deviceType === undefined
            ? []
            : [
                [
                  model,
                  // why: a bounded `maxRuntimeVersion` is simctl saying no later runtime will support the
                  // device type; without one simctl says nothing, so there is no `legacy`.
                  deviceType.maxRuntimeVersionListed
                    ? {
                        id: deviceType.identifier,
                        legacy: !isUnboundedMax(deviceType.maxRuntimeVersion),
                      }
                    : { id: deviceType.identifier },
                ],
              ];
        }),
      ),
      modelRuntimes: Object.fromEntries(
        models.map((model) => [model, pairedVersions(catalog, findDeviceType(catalog, model))]),
      ),
      models,
      runtimes: [...new Set(installedRuntimes.map((runtime) => runtime.version))],
      // why: read anew each time, since the lists arrive once the slimming program has answered; none is what a worker that cannot slim says.
      ...(this.#serving() ? { slimCategories: this.#slimming?.slimCategories ?? [] } : {}),
    };
  }

  async slimAdvisories(): Promise<readonly DriverAdvisory[]> {
    if (!this.#serving() || !this.#slimByDefault) {
      return [];
    }

    const catalog = await this.#simctl.loadCatalog();
    const unsupportedVersions = [
      ...new Set(
        catalog.runtimes
          .filter((runtime) => runtime.isAvailable)
          .filter((runtime) => !supportsPersistentSlim(iosRuntimeVersionFromId(runtime.identifier)))
          .map((runtime) => runtime.version),
      ),
    ].sort(compareVersions);

    if (unsupportedVersions.length === 0) {
      return [];
    }

    const plural = unsupportedVersions.length > 1;
    return [
      {
        code: "slim-runtime-unsupported",
        message:
          `The default device mode is slim, but iOS ${unsupportedVersions.join(", ")} ${plural ? "are" : "is"} ` +
          `below the 18.5 persistent-override floor; devices on ${plural ? "those runtimes" : "that runtime"} ` +
          `get full devices -- \`launchctl disable\` overrides do not survive a reboot below iOS 18.5`,
      },
    ];
  }
}
