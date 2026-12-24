import { type OsRange } from "../contract/grammar/index.js";
import { requestedClass } from "../contract/index.js";
import {
  BadDeviceRequestError,
  type DeviceRequest,
  type Driver,
  type DriverCatalogEntry,
  type ExactDeviceRequest,
  RuntimeMissingError,
  UnknownModelError,
  type DeviceClass,
  type DeviceMode,
  type Platform,
  type VirtualSpec,
} from "../driver-api/index.js";
import {
  baselineMismatch,
  type DeviceRequirement,
  exactRequirement,
  specMode,
  type TargetResolution,
} from "../core/domain/index.js";
import {
  BaselineMismatchError,
  BaselineStaleError,
  NoDriverError,
  UnknownBaselineError,
} from "../core/errors/index.js";
import { type CurrentBaseline } from "../core/index.js";
import { classCandidates, findCatalogModel, modelClass } from "../contract/catalog/index.js";
import { asError, ModeUnavailableError, VirtualDevicesOffError } from "./errors/index.js";
import { type LeaseAcquisitionCoordinatorOptions } from "./acquisition-ports.js";
import {
  downloadingProgress,
  type DownloadingProgress,
  fullSpec,
  matchingRuntimes,
  newestRuntime,
  requestedRange,
  requiredOs,
  runtimeMissing,
  sameDownloadingProgress,
} from "./acquisition-requests.js";
import { type LeaseRequestOptions } from "./wait-queue.js";

export type AcquisitionSpecResolverOptions = Pick<
  LeaseAcquisitionCoordinatorOptions,
  | "baselines"
  | "catalog"
  | "components"
  | "defaultImageTags"
  | "defaultModes"
  | "drivers"
  | "modelPreferences"
  | "servedModes"
  | "slimUnavailable"
>;

interface ResolvedSpec {
  readonly spec: VirtualSpec;
  readonly requirement: DeviceRequirement;
  readonly classOf: ((model: string) => DeviceClass | undefined) | undefined;
}

/** why: a missing runtime that a download could supply, named by its component. */
function isInstallable(error: unknown): boolean {
  return (
    error instanceof RuntimeMissingError && error.downloadable && error.component !== undefined
  );
}

/** why: ADR 0133 §4: names the program and doctor, not `ios.modes`, which the operator set right. */
function slimUnavailableText(
  asked: DeviceMode,
  served: readonly DeviceMode[],
  why: string,
): string {
  const refusal =
    asked === "slim"
      ? `This worker cannot serve slim iOS simulators: ${why}.`
      : `This worker serves only slim iOS simulators, and cannot now: ${why}.`;
  const other = served.includes("full")
    ? ', or ask for a full one (--mode full, or mode: "full")'
    : "";
  return `${refusal} Run \`simlock doctor\` on that worker${other}`;
}

/** why: turns a request into the exact spec a driver resolves, and a baseline request into that baseline's spec, so the root and the workflow never resolve a spec themselves. */
export class AcquisitionSpecResolver {
  constructor(private readonly options: AcquisitionSpecResolverOptions) {}

  defaultMode(platform: Platform): DeviceMode {
    return this.options.defaultModes[platform] ?? "full";
  }

  /** why: the modes this worker serves on a platform; a platform with no `ios.modes` of its own serves both (ADR 0082 §1). */
  servedModes(platform: Platform): readonly DeviceMode[] {
    return this.options.servedModes[platform] ?? ["slim", "full"];
  }

  async resolveSpec(
    driver: Driver,
    request: DeviceRequest,
    options: LeaseRequestOptions,
    onProgress: (progress: DownloadingProgress) => void,
    requireServed = true,
  ): Promise<ResolvedSpec> {
    // why: before the baseline branch, any catalog read, download or wait: a phones-only platform makes no virtual device (ADR 0084 §2).
    if (!this.options.catalog.virtualDevices(request.platform)) {
      throw new VirtualDevicesOffError(request);
    }
    if (request.baseline !== undefined) {
      return this.#resolveBaseline(driver, request.baseline, request);
    }
    const candidates = this.#candidates(request, options);
    if (candidates.length <= 1) {
      const [only] = candidates;
      const named = only === undefined ? request : { ...request, backend: only };
      return this.#resolveOn(driver, named, options, onProgress, requireServed);
    }
    return this.#walk(driver, request, candidates, options, onProgress, requireServed);
  }

  /** why: ADR 0102 §5: each candidate resolves the whole request on its own catalog with downloads off, and the first success takes it; else the first failure a download could fix runs again with the lease's download setting, and answers its own error when downloads are off; with no such failure, the first candidate's error answers. */
  async #walk(
    driver: Driver,
    request: DeviceRequest,
    candidates: readonly string[],
    options: LeaseRequestOptions,
    onProgress: (progress: DownloadingProgress) => void,
    requireServed: boolean,
  ): Promise<ResolvedSpec> {
    const offline = { ...options, allowDownload: false };
    let firstError: unknown;
    let installable: { readonly backend: string; readonly error: unknown } | undefined;
    for (const backend of candidates) {
      try {
        return await this.#resolveOn(
          driver,
          { ...request, backend },
          offline,
          onProgress,
          requireServed,
        );
      } catch (error: unknown) {
        firstError ??= error;
        if (isInstallable(error)) installable ??= { backend, error };
      }
    }
    if (installable === undefined) throw firstError;
    if (options.allowDownload !== true) throw installable.error;
    return this.#resolveOn(
      driver,
      { ...request, backend: installable.backend },
      options,
      onProgress,
      requireServed,
    );
  }

  /** why: ADR 0102 §5: the backends a plain request may be made on, in the operator's order, narrowed to the one `requires` names; a platform with one way to make devices has none to choose. */
  #candidates(request: DeviceRequest, options: LeaseRequestOptions): readonly string[] {
    if (request.backend !== undefined) return [request.backend];
    const running = this.options.catalog.backends(request.platform);
    if (running.length === 0 && this.options.catalog.hasBackends(request.platform)) {
      throw new NoDriverError(request.platform);
    }
    const named = running.filter((id) => options.requires?.includes(id) === true);
    const narrowed = named.length === 0 ? running : named;
    if (request.imageTag === undefined) return narrowed;
    const taking = narrowed.filter((id) =>
      this.options.catalog.backendTakesImageTags(request.platform, id),
    );
    if (taking.length > 0) return taking;
    const [dropped] = narrowed;
    if (dropped === undefined) return narrowed;
    throw new BadDeviceRequestError(
      `${request.platform} lease requests do not take an image tag on ${dropped}`,
    );
  }

  async #resolveOn(
    driver: Driver,
    request: DeviceRequest,
    options: LeaseRequestOptions,
    onProgress: (progress: DownloadingProgress) => void,
    requireServed: boolean,
  ): Promise<ResolvedSpec> {
    const tag = this.#defaultTag(request);
    if (tag !== undefined) {
      try {
        return await this.#resolveAttempt(
          driver,
          { ...request, imageTag: tag },
          { ...options, allowDownload: false },
          onProgress,
          true,
          requireServed,
        );
      } catch (error: unknown) {
        // why: only a missing runtime says the tag cannot be met here; any other refusal is the request's answer (ADR 0078 §2).
        if (!(error instanceof RuntimeMissingError)) throw error;
      }
    }
    return this.#resolveAttempt(driver, request, options, onProgress, false, requireServed);
  }

  /** why: the image tag the worker gives this request, or none for a request the default does not apply to (ADR 0078 §1). */
  #defaultTag(request: DeviceRequest): string | undefined {
    if (request.imageTag !== undefined || request.physical === true) return undefined;
    return this.options.defaultImageTags[request.platform];
  }

  /** why: a spec the driver chose from a kept listing may be an older OS than the host has now, so a mode refusal is tried once more after a fresh listing, for every request, like the refusals #fromListing retries. */
  async #resolveAttempt(
    driver: Driver,
    request: DeviceRequest,
    options: LeaseRequestOptions,
    onProgress: (progress: DownloadingProgress) => void,
    defaultTag: boolean,
    requireServed: boolean,
  ): Promise<ResolvedSpec> {
    const attempt = (fresh: boolean) =>
      this.#attemptOnce(driver, request, options, onProgress, defaultTag, requireServed, fresh);
    try {
      return await attempt(false);
    } catch (error: unknown) {
      if (!(error instanceof ModeUnavailableError)) throw error;
      return attempt(true);
    }
  }

  async #attemptOnce(
    driver: Driver,
    request: DeviceRequest,
    options: LeaseRequestOptions,
    onProgress: (progress: DownloadingProgress) => void,
    defaultTag: boolean,
    requireServed: boolean,
    fresh: boolean,
  ): Promise<ResolvedSpec> {
    const mode = request.mode ?? this.defaultMode(request.platform);
    this.#requireMode(request, mode, requireServed);
    const range = requestedRange(request);
    const target = await this.#target(driver, request, mode, range, fresh);
    // why: A range was settled against the catalog above, so it never installs (ADR 0015 §5).
    const exact = defaultTag ? { ...target.exact, defaultTag: true as const } : target.exact;
    const resolved = await this.#resolveOrInstall(onProgress, driver, exact, {
      ...options,
      allowDownload: options.allowDownload === true && range === undefined,
    });
    const spec = checkedSpec(resolved, request, mode);
    this.#requireNotFallenBack(spec, mode);
    return {
      classOf: target.classOf,
      requirement: target.requirement ?? exactRequirement(spec),
      spec,
    };
  }

  /** why: an exact model reads no listing itself, but the driver resolves its OS from the kept one, so a retry drops it first. */
  async #target(
    driver: Driver,
    request: DeviceRequest,
    mode: DeviceMode,
    range: OsRange | undefined,
    fresh: boolean,
  ): Promise<ResolvedTarget> {
    if (range !== undefined) return this.#resolveRanged(request, mode, range, fresh);
    const exact = this.#exactTarget(request, mode);
    if (exact === undefined) return this.#resolveExactClass(driver, request, mode, fresh);
    if (fresh) await this.options.catalog.listCatalog(request.platform, catalogRead(request, true));
    return exact;
  }

  /** why: the mode checks that run before the spec is resolved, so a refused request downloads nothing; a seed is made in a mode no lease is asked for, so it skips the served check. */
  #requireMode(request: DeviceRequest, mode: DeviceMode, requireServed: boolean): void {
    if (request.except !== undefined && mode !== "slim") {
      throw new BadDeviceRequestError(
        "except needs a slim lease (this worker's default mode is full)",
      );
    }
    if (requireServed) this.#requireServed(request.platform, mode);
  }

  /** why: the asked or default mode is checked before the spec is resolved, so a refused mode downloads nothing (ADR 0082 §2). */
  #requireServed(platform: Platform, mode: DeviceMode): void {
    const served = this.servedModes(platform);
    if (served.includes(mode)) return;
    const why = platform === "ios" ? this.options.slimUnavailable?.() : undefined;
    if (why !== undefined && (mode === "slim" || served.length === 0)) {
      throw new ModeUnavailableError(mode, served, slimUnavailableText(mode, served, why));
    }
    const other = mode === "full" ? "slim" : "full";
    throw new ModeUnavailableError(
      mode,
      served,
      `This worker does not serve ${mode} iOS simulators (ios.modes is ${JSON.stringify(served)}); ` +
        `ask for a ${other} one (--mode ${other}, or mode: "${other}")`,
    );
  }

  /** why: a slim request the driver could only answer with a full spec (iOS below 18.5, ADR 0007 §4) is refused on a worker without full, not granted the device the operator turned off (ADR 0082 §2). */
  #requireNotFallenBack(spec: VirtualSpec, asked: DeviceMode): void {
    const served = this.servedModes(spec.platform);
    if (asked !== "slim" || spec.mode === "slim" || served.includes("full")) return;
    throw new ModeUnavailableError(
      "full",
      served,
      `iOS ${spec.osVersion} cannot be slimmed, and this worker does not serve full iOS simulators ` +
        `(ios.modes is ${JSON.stringify(served)}); ask for iOS 18.5 or newer`,
    );
  }

  /** why: a baseline's own mode is checked as soon as its spec is known, before anything is copied (ADR 0082 §2). */
  #requireBaselineServed(name: string, spec: VirtualSpec): void {
    const served = this.servedModes(spec.platform);
    const mode = specMode(spec);
    if (served.includes(mode)) return;
    const why = mode === "slim" ? this.options.slimUnavailable?.() : undefined;
    if (why !== undefined) {
      throw new ModeUnavailableError(
        mode,
        served,
        `Baseline "${name}" is slim. ${slimUnavailableText(mode, [], why)}`,
      );
    }
    throw new ModeUnavailableError(
      mode,
      served,
      `Baseline "${name}" is ${mode}, and this worker does not serve ${mode} iOS simulators ` +
        `(ios.modes is ${JSON.stringify(served)})`,
    );
  }

  /** why: a request naming a baseline takes the baseline's own platform, model, OS, mode and image tag; no download is ever attempted. */
  async #resolveBaseline(
    driver: Driver,
    name: string,
    request: DeviceRequest,
  ): Promise<{
    readonly spec: VirtualSpec;
    readonly requirement: DeviceRequirement;
    readonly classOf: undefined;
  }> {
    const current = this.options.baselines.current(name);
    if (current === undefined) throw new UnknownBaselineError(name);
    const entry = (await this.options.catalog.listCatalog(current.platform))[0];
    const mismatch = baselineMismatch(current, request, entry ?? { modelAliases: {}, models: [] });
    if (mismatch !== undefined) {
      throw new BaselineMismatchError(name, mismatch.field, mismatch.message);
    }
    if (current.staleReason !== undefined) throw new BaselineStaleError(name, current.staleReason);
    const spec = baselineSpec(current);
    this.#requireBaselineServed(name, spec);
    if (request.except !== undefined && spec.mode !== "slim") {
      throw new BadDeviceRequestError(`except needs a slim lease (baseline "${name}" is full)`);
    }
    if (request.except !== undefined) {
      // why: the driver judges the names (ADR 0066 §2); its answer is dropped, the baseline's spec stands.
      await driver.resolveSpec({
        except: request.except,
        mode: "slim",
        model: spec.model,
        osVersion: spec.osVersion,
        platform: spec.platform,
        ...(spec.imageTag === undefined ? {} : { imageTag: spec.imageTag }),
      });
    }
    return { classOf: undefined, requirement: exactRequirement(spec), spec };
  }

  /**
   * why: The exact request an exact-model request already is, answered without reading a listing;
   * `undefined` for one that names no model.
   */
  #exactTarget(request: DeviceRequest, mode: DeviceMode): ResolvedTarget | undefined {
    const { class: _class, model, ...rest } = request;
    return model === undefined ? undefined : { exact: { ...rest, mode, model } };
  }

  /**
   * why: a class request for an exact untagged version no candidate fits is refused before any driver is asked, so the driver is asked here, with downloads off, for each candidate in turn at that level until one refusal names the component to install (a model whose range leaves the level out names none), and the refusal stays not downloadable.
   */
  async #resolveExactClass(
    driver: Driver,
    request: DeviceRequest,
    mode: DeviceMode,
    fresh: boolean,
  ): Promise<ResolvedTarget> {
    let tried: readonly string[] = [];
    try {
      return await this.#resolveClass(request, mode, undefined, fresh, (candidates) => {
        tried = candidates;
      });
    } catch (error: unknown) {
      if (
        !(error instanceof RuntimeMissingError) ||
        tried.length === 0 ||
        request.osVersion === undefined ||
        request.imageTag !== undefined
      ) {
        throw error;
      }
      const { class: _class, ...rest } = request;
      for (const model of tried) {
        const component = await this.#componentMissing(driver, { ...rest, mode, model });
        if (component !== undefined) {
          error.withInstallHint(component);
          break;
        }
      }
      throw error;
    }
  }

  /** why: the component a driver's refusal of this exact request names, or none when it accepts or names none. */
  async #componentMissing(
    driver: Driver,
    request: Parameters<Driver["resolveSpec"]>[0],
  ): Promise<string | undefined> {
    try {
      await driver.resolveSpec(request);
    } catch (missing: unknown) {
      if (missing instanceof RuntimeMissingError) return missing.component;
    }
    return undefined;
  }

  async #resolveClass(
    request: DeviceRequest,
    mode: DeviceMode,
    range: OsRange | undefined,
    fresh: boolean,
    onRefused?: (candidates: readonly string[]) => void,
  ): Promise<ResolvedTarget> {
    const deviceClass = requestedClass({ class: request.class });
    return this.#fromListing(
      request,
      (entry) => this.#classTarget(entry, deviceClass, request, mode, range, onRefused),
      fresh,
    );
  }

  /** why: a driver may answer a listing from a kept read, and a runtime installed since must not refuse a request, so a refusal reached from a listing is tried once more from a fresh one. A request that is not refused reads no more. */
  async #fromListing(
    request: DeviceRequest,
    build: (entry: DriverCatalogEntry | undefined) => ResolvedTarget,
    fresh: boolean,
  ): Promise<ResolvedTarget> {
    const { platform } = request;
    if (fresh) {
      return build(
        (await this.options.catalog.listCatalog(platform, catalogRead(request, true)))[0],
      );
    }
    try {
      return build((await this.options.catalog.listCatalog(platform, catalogRead(request)))[0]);
    } catch (error: unknown) {
      if (!(error instanceof RuntimeMissingError || error instanceof UnknownModelError))
        throw error;
      return build(
        (await this.options.catalog.listCatalog(platform, catalogRead(request, true)))[0],
      );
    }
  }

  #classTarget(
    entry: DriverCatalogEntry | undefined,
    deviceClass: DeviceClass,
    request: DeviceRequest,
    mode: DeviceMode,
    range: OsRange | undefined,
    onRefused?: (candidates: readonly string[]) => void,
  ): ResolvedTarget {
    if (entry === undefined) throw new UnknownModelError(request.platform, undefined, deviceClass);
    const candidates = classCandidates(
      entry,
      deviceClass,
      this.options.modelPreferences[request.platform]?.[deviceClass] ?? [],
    );
    if (candidates.length === 0) {
      throw new UnknownModelError(request.platform, undefined, deviceClass);
    }
    const chosen = candidates.find(
      (candidate) => matchingRuntimes(entry, candidate, request, range).length > 0,
    );
    if (chosen === undefined) {
      onRefused?.(candidates);
      throw runtimeMissing(entry, candidates, request, range, request.osVersion ?? "default");
    }
    return {
      ...this.#rangedTarget(
        entry,
        chosen,
        { class: deviceClass, kind: "class" },
        request,
        mode,
        range,
      ),
      classOf: (candidate) => modelClass(entry, candidate),
    };
  }

  async #resolveRanged(
    request: DeviceRequest,
    mode: DeviceMode,
    range: OsRange,
    fresh: boolean,
  ): Promise<ResolvedTarget> {
    if (request.model === undefined) return this.#resolveClass(request, mode, range, fresh);
    const model = request.model;
    return this.#fromListing(
      request,
      (entry) => {
        if (entry === undefined) throw new UnknownModelError(request.platform, model);
        const listed = findCatalogModel(entry, model);
        if (listed === undefined) throw new UnknownModelError(request.platform, model);
        return this.#rangedTarget(
          entry,
          listed,
          { kind: "model", model: listed },
          request,
          mode,
          range,
        );
      },
      fresh,
    );
  }

  #rangedTarget(
    entry: DriverCatalogEntry,
    model: string,
    target: DeviceRequirement["target"],
    request: DeviceRequest,
    mode: DeviceMode,
    range: OsRange | undefined,
  ): ResolvedTarget {
    const { class: _class, model: _model, ...rest } = request;
    const osVersion =
      range === undefined
        ? request.osVersion === undefined
          ? undefined
          : (matchingRuntimes(entry, model, request, range)[0] ?? request.osVersion)
        : newestRuntime(entry, model, request, range);
    return {
      exact: {
        ...rest,
        mode,
        model,
        ...(osVersion === undefined ? {} : { osVersion }),
      },
      requirement: {
        imageTag: request.imageTag,
        osVersion: requiredOs(entry, osVersion, range),
        platform: request.platform,
        target,
      },
    };
  }

  /**
   * why: Resolves the request; when its runtime is missing, a download could supply it, and the
   * request may download, asks the installer for it and resolves once more. The installer skips
   * the install when, by the time this call reaches the front of its queue, `resolveSpec` no
   * longer fails with `RuntimeMissingError` -- another install made the runtime available.
   * Without `allowDownload` the first failure stands and the installer is never called.
   *
   * The installer's reports reach the requester as the `downloading` stage, through the queue
   * like every other stage. A report equal to the last one sent is skipped, so a percentage is
   * sent once per whole number.
   */
  async #resolveOrInstall(
    onProgress: (progress: DownloadingProgress) => void,
    driver: Driver,
    request: ExactDeviceRequest,
    options: LeaseRequestOptions,
  ): Promise<VirtualSpec> {
    try {
      return await driver.resolveSpec(request);
    } catch (error: unknown) {
      if (
        !(error instanceof RuntimeMissingError) ||
        !error.downloadable ||
        error.component === undefined ||
        options.allowDownload !== true
      ) {
        throw error;
      }
      const { component } = error;
      let lastSent: DownloadingProgress | undefined;
      await this.options.components.install({
        component,
        onProgress: (progress) => {
          const next = downloadingProgress(component, progress);
          if (lastSent !== undefined && sameDownloadingProgress(lastSent, next)) return;
          lastSent = next;
          onProgress(next);
        },
        platform: request.platform,
        requesterId: options.requesterId,
        stillNeeded: async () => {
          try {
            await driver.resolveSpec(request);
            return false;
          } catch (stillMissing: unknown) {
            return stillMissing instanceof RuntimeMissingError;
          }
        },
      });
      return driver.resolveSpec(request);
    }
  }

  /**
   * why: ADR 0090 §4: the spec `simlock seed` makes a seed for, resolved as a lease resolves it with downloads off, except that the
   * served-mode check is skipped and the spec is full, because one seed serves every mode. Throws the lease's own refusals.
   */
  async resolveSeedSpec(request: {
    readonly platform: Platform;
    readonly model: string;
    readonly osVersion?: string;
    readonly imageTag?: string;
  }): Promise<VirtualSpec> {
    const driver = this.options.drivers.get(request.platform);
    const { spec } = await this.resolveSpec(
      driver,
      { ...request, ...this.#seedBackend(request.platform), mode: "full" },
      { allowDownload: false, ownerId: "seed", requesterId: "seed" },
      () => undefined,
      false,
    );
    return spec;
  }

  /** why: ADR 0102 §3 and ADR 0131 §4: seeds stay with the platform's default backend, so a seed's spec names it and walks no backends; with it not running, no driver settles seeds on the platform. A platform with virtual devices off is refused by the resolution that follows (`VirtualDevicesOffError`), before any backend is chosen. */
  #seedBackend(platform: Platform): { readonly backend?: string } {
    const { catalog } = this.options;
    if (!catalog.hasBackends(platform) || !catalog.virtualDevices(platform)) return {};
    const standing = catalog.defaultBackend(platform);
    if (standing === undefined || !catalog.backends(platform).includes(standing)) {
      throw new Error(`no ${platform} driver settles seeds`);
    }
    return { backend: standing };
  }

  async resolve(request: DeviceRequest): Promise<TargetResolution> {
    let driver: Driver;
    try {
      driver = this.options.drivers.get(request.platform);
    } catch (error: unknown) {
      return { message: asError(error).message, refusal: "no-driver" };
    }
    try {
      const { spec } = await this.resolveSpec(
        driver,
        request,
        { allowDownload: false, ownerId: "warm-pool", requesterId: "warm-pool" },
        () => undefined,
      );
      return { spec };
    } catch (error: unknown) {
      return {
        message: asError(error).message,
        refusal: refusalOf(error),
        ...(targetMustChange(error, request) ? { targetMustChange: true } : {}),
      };
    }
  }
}

/** why: the exact spec of a baseline's current version, which a request naming the baseline stands for. */
export function baselineSpec(current: CurrentBaseline): VirtualSpec {
  return {
    baseline: { name: current.name, version: current.version },
    ...(current.backend === undefined ? {} : { backend: current.backend }),
    model: current.model,
    osVersion: current.osVersion,
    physical: false,
    platform: current.platform,
    ...(current.mode === "slim" ? { mode: "slim" as const } : {}),
    ...(current.imageTag === undefined ? {} : { imageTag: current.imageTag }),
  };
}

/**
 * why: The spec a driver resolved, held to what the request asked. The image tag is the request's, or
 * none: a driver that returns another, or one the request did not name, would plan the device
 * into a pool the request did not ask for. Full is a guarantee (ADR 0007 §5): a slim spec is
 * accepted only for a slim request, so a driver that returns the wrong thing still cannot put a
 * full request on a slim device.
 */
function checkedSpec(resolved: VirtualSpec, request: DeviceRequest, mode: DeviceMode): VirtualSpec {
  if (resolved.imageTag !== request.imageTag) {
    throw new Error(
      `The ${request.platform} driver resolved image tag ${String(resolved.imageTag)} ` +
        `for a request naming ${String(request.imageTag)}`,
    );
  }
  return mode === "slim" ? resolved : fullSpec(resolved);
}

// why: a runtime the operator can install by hand meets a target that names its version; a target with no version names none to install.
function targetMustChange(error: unknown, request: DeviceRequest): boolean {
  if (!(error instanceof RuntimeMissingError) || error.downloadable) return false;
  return !error.installableByHand || request.osVersion === undefined;
}

function refusalOf(error: unknown): Exclude<TargetResolution, { spec: VirtualSpec }>["refusal"] {
  if (error instanceof RuntimeMissingError) return "runtime-missing";
  if (error instanceof UnknownModelError) return "unknown-model";
  if (error instanceof ModeUnavailableError) return "mode-unavailable";
  return "unresolvable";
}

interface ResolvedTarget {
  readonly exact: ExactDeviceRequest;
  readonly requirement?: DeviceRequirement;
  readonly classOf?: (model: string) => DeviceClass | undefined;
}

/** why: a read of the catalog for a request that names a backend answers that backend's own entry. */
function catalogRead(
  request: DeviceRequest,
  fresh = false,
): { readonly fresh?: boolean; readonly backend?: string } {
  return {
    ...(fresh ? { fresh } : {}),
    ...(request.backend === undefined ? {} : { backend: request.backend }),
  };
}
