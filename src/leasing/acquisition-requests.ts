import {
  compareVersions,
  type OsRange,
  parseOsConstraint,
  satisfies,
  zeroMinorSpelling,
} from "../contract/grammar/index.js";
import { requestedClass } from "../contract/index.js";
import { type ComponentInstallerProgress } from "../core/index.js";
import {
  type LeaseProgress,
  type DeviceRequirement,
  type PhysicalRequest,
} from "../core/domain/index.js";
import {
  type DeviceRequest,
  type DriverCatalogEntry,
  RuntimeMissingError,
  type VirtualSpec,
} from "../driver-api/index.js";
import { pairedRuntimes, untaggedRuntimes } from "../contract/catalog/index.js";

export function physicalRequestOf(
  request: DeviceRequest,
  deviceTags: readonly string[] = [],
): PhysicalRequest {
  return {
    platform: request.platform,
    ...(deviceTags.length === 0 ? {} : { tags: deviceTags }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.class === undefined ? {} : { class: request.class }),
    ...(request.osVersion === undefined ? {} : { osVersion: request.osVersion }),
  };
}

export function fullSpec(spec: VirtualSpec): VirtualSpec {
  if (spec.mode === undefined) return spec;
  const { mode: _mode, ...full } = spec;
  return full;
}

export type DownloadingProgress = Extract<LeaseProgress, { readonly stage: "downloading" }>;

export function downloadingProgress(
  component: string,
  progress: ComponentInstallerProgress,
): DownloadingProgress {
  if (progress.stage === "waiting") return { component, stage: "downloading", waiting: true };
  const { percent } = progress;
  return percent === undefined
    ? { component, stage: "downloading", waiting: false }
    : { component, percent: Math.floor(percent), stage: "downloading", waiting: false };
}

/** why: both reports are for the one component a `#resolveOrInstall` call downloads. */
export function sameDownloadingProgress(
  left: DownloadingProgress,
  right: DownloadingProgress,
): boolean {
  return left.waiting === right.waiting && left.percent === right.percent;
}

export function matchingRuntimes(
  entry: DriverCatalogEntry,
  model: string,
  request: Pick<DeviceRequest, "imageTag" | "osVersion" | "platform">,
  range: OsRange | undefined,
): string[] {
  const levels =
    request.imageTag === undefined ? untaggedRuntimes(entry, model) : pairedRuntimes(entry, model);
  return inRequest(entry, levels, request, range);
}

function inRequest(
  entry: DriverCatalogEntry,
  levels: readonly string[],
  request: Pick<DeviceRequest, "imageTag" | "osVersion" | "platform">,
  range: OsRange | undefined,
): string[] {
  const { imageTag, osVersion } = request;
  const fits = (runtime: string, wanted: string | undefined): boolean =>
    (range === undefined
      ? wanted === undefined || runtime === wanted
      : satisfies(runtime, range)) &&
    (imageTag === undefined ||
      (entry.images ?? []).some((image) => image.runtime === runtime && image.tag === imageTag));
  const literal = levels.filter((runtime) => fits(runtime, osVersion));
  if (literal.length > 0 || range !== undefined || request.platform !== "android") return literal;
  const zeroMinor = osVersion === undefined ? undefined : zeroMinorSpelling(osVersion);
  return zeroMinor === undefined ? literal : levels.filter((runtime) => fits(runtime, zeroMinor));
}

/** why: ADR 0118 §3: the refusal for a request no level fits; it names `--image-tag` when a level only a tag reaches would have fitted an untagged one. */
export function runtimeMissing(
  entry: DriverCatalogEntry,
  models: readonly string[],
  request: DeviceRequest,
  range: OsRange | undefined,
  os: string,
): RuntimeMissingError {
  const error = new RuntimeMissingError(request.platform, os);
  if (request.osVersion === undefined && range === undefined) {
    // why: only a class request reaches here with no version (a model's refusal carries its range), so the class names what was asked.
    error.message = `No installed ${request.platform} runtime fits class ${requestedClass({ class: request.class })}`;
  }
  const tagOnly =
    request.imageTag === undefined &&
    models.some(
      (model) => inRequest(entry, pairedRuntimes(entry, model), request, range).length > 0,
    );
  if (tagOnly) {
    error.message +=
      ": only images that need their image tag named fit; list them with simlock catalog and pass --image-tag";
  }
  return error;
}

/** why: the newest runtime `model` pairs with that the request's range accepts, or none installed. */
export function newestRuntime(
  entry: DriverCatalogEntry,
  model: string,
  request: DeviceRequest,
  range: OsRange,
): string {
  const newest = matchingRuntimes(entry, model, request, range).sort(compareVersions).at(-1);
  if (newest === undefined) throw runtimeMissing(entry, [model], request, range, range.text);
  return newest;
}

/** why: what a device's OS must satisfy: the range, the exact version named, or any installed runtime. */
export function requiredOs(
  entry: DriverCatalogEntry,
  osVersion: string | undefined,
  range: OsRange | undefined,
): DeviceRequirement["osVersion"] {
  if (range !== undefined) return range;
  return osVersion === undefined
    ? { kind: "installed", versions: entry.runtimes }
    : { kind: "exact", version: osVersion };
}

/** why: the request's OS range, when its `osVersion` is one rather than an exact version. */
export function requestedRange(request: DeviceRequest): OsRange | undefined {
  if (request.osVersion === undefined) return undefined;
  const parsed = parseOsConstraint(request.osVersion);
  return parsed.ok && parsed.constraint.kind === "range" ? parsed.constraint : undefined;
}
