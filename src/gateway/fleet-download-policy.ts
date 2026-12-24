import type { GatewayDownloads } from "../core/config/index.js";
import type { Platform } from "../contract/index.js";
import { parseOsConstraint, satisfies } from "../contract/grammar/index.js";
import { DispatchError } from "../dispatch/index.js";
import type { FleetWaiter } from "./queue.js";
import type { Rejection } from "./routing/index.js";

/**
 * why: I13: the component id a worker's `component.install` takes for a request's runtime. The composition
 * root builds it from the backends' definitions and hands it in, so the gateway names no backend and imports no driver.
 */
export type ComponentFor = (
  platform: Platform,
  requires: readonly string[] | undefined,
  version: string,
) => string;

/**
 * why: ADR 0115 §2: the gateway's policy only narrows what a worker's own `downloads.policy` allows.
 * This refuses a `RUNTIME_MISSING` verdict with why the gateway started no install and, where one
 * would supply a runtime the request matches, the install command an operator would run (a reason
 * only where the gateway could have installed); it answers `undefined` for a request the verdict
 * should reach the caller for as it is.
 */
export function refuseDownload(
  waiter: FleetWaiter,
  verdict: Rejection,
  downloads: GatewayDownloads,
  workerId: string | null | undefined,
  componentFor: ComponentFor,
): DispatchError | undefined {
  const { request } = waiter;
  const platform = request.platform;
  if (request.imageTag !== undefined || request.baseline !== undefined) return undefined;
  const osVersion = exactVersion(platform, request.osVersion);
  if (osVersion === undefined) return withoutMinor(waiter, verdict);
  const missing = `Runtime missing for ${platform} ${osVersion}`;
  if (belowIosDownloadFloor(platform, osVersion)) {
    return new DispatchError(
      verdict.code,
      `${missing}: iOS ${osVersion} predates Xcode's automatic download support (introduced for iOS 16.0 and newer); install it manually via Xcode`,
      verdict.details,
    );
  }
  // why: every worker that lacks the runtime has `downloads.policy: "never"`, which refuses an install however the request is sent, so no command and no retry advice could help; the reason is the policy's, never `no-wait`, which a retry without `--no-wait` could not clear.
  const never = neverInstallsBecause(waiter);
  if (workerId === null) {
    return new DispatchError(
      verdict.code,
      `${missing}: downloads are disabled on every worker that could run it now`,
      { ...verdict.details, ...(never === undefined ? { reason: "gateway-policy" } : {}) },
    );
  }
  const command = installCommand(waiter, osVersion, workerId, componentFor);
  if (never !== undefined) {
    return new DispatchError(
      verdict.code,
      `${missing}: ${never}; an operator can install it with: ${command}`,
      verdict.details,
    );
  }
  const constraint = downloads.policy === "allowlist" ? downloads.allow?.[platform] : undefined;
  const allowed = policyAllows(downloads, platform, osVersion);
  const details = (reason: "gateway-policy" | "no-wait") => ({ ...verdict.details, reason });
  if (allowed) {
    // why: a request that may not wait cannot wait for an install, so the policy is checked first and this is what is left.
    if (waiter.options.noWait !== true) return undefined;
    return new DispatchError(
      verdict.code,
      `${missing}: this gateway installs it only for a request that may wait; send it again without --no-wait`,
      details("no-wait"),
    );
  }
  const policy =
    downloads.policy === "never"
      ? "this gateway does not let lease requests start installs"
      : `this gateway lets lease requests install only ${platform} ${constraint ?? "none"}`;
  return new DispatchError(
    verdict.code,
    `${missing}: ${policy}; an operator can install it with: ${command}`,
    details("gateway-policy"),
  );
}

/** why: the iOS version a request names with no minor installs nothing: `16` matches only a runtime named exactly `16` (ADR 0115 §2). */
function withoutMinor(waiter: FleetWaiter, verdict: Rejection): DispatchError | undefined {
  const { platform, osVersion } = waiter.request;
  const parsed = parseOsConstraint(osVersion ?? "");
  if (
    platform !== "ios" ||
    osVersion === undefined ||
    !parsed.ok ||
    parsed.constraint.kind !== "exact"
  ) {
    return undefined;
  }
  return new DispatchError(
    verdict.code,
    `Runtime missing for ${platform} ${osVersion}: a request for an iOS version without its minor never installs; name it with its minor`,
    verdict.details,
  );
}

/** why: ADR 0115 §2: what a request that no policy could make install says, for the refusal that gives an operator's command: a class never installs, and a request that asked for no download starts none. */
function neverInstallsBecause(waiter: FleetWaiter): string | undefined {
  if (waiter.request.model === undefined) return "a request for a device class never installs";
  return waiter.options.allowDownload === true
    ? undefined
    : "a request without --allow-download starts no install";
}

function installCommand(
  waiter: FleetWaiter,
  osVersion: string,
  workerId: string | undefined,
  componentFor: ComponentFor,
) {
  const component = componentFor(waiter.request.platform, waiter.options.requires, osVersion);
  return `simlock --gateway component install ${waiter.request.platform} ${component} --worker ${workerId ?? "<worker id>"}`;
}

/**
 * why: ADR 0115 §1: the exact version the gateway installs for this request before routing it, or
 * `undefined` when it installs none: the request never installs, the policy refuses it, or it may not wait.
 */
export function installVersion(
  waiter: FleetWaiter,
  downloads: GatewayDownloads,
  componentFor: ComponentFor,
): { readonly component: string; readonly osVersion: string } | undefined {
  const osVersion = installableVersion(waiter);
  if (osVersion === undefined || waiter.options.noWait === true) return undefined;
  if (belowIosDownloadFloor(waiter.request.platform, osVersion)) return undefined;
  return policyAllows(downloads, waiter.request.platform, osVersion)
    ? {
        component: componentFor(waiter.request.platform, waiter.options.requires, osVersion),
        osVersion,
      }
    : undefined;
}

// why: the worker's iOS driver refuses every install below 16.0 (IOS_DOWNLOAD_FLOOR in drivers/ios/backends/simctl/runtime-versions.ts, which this
// copies: the gateway may not import a driver), so a command or an install attempt for such a version can only fail.
function belowIosDownloadFloor(platform: Platform, version: string): boolean {
  return platform === "ios" && allows("<16.0", version);
}

function policyAllows(downloads: GatewayDownloads, platform: Platform, osVersion: string): boolean {
  if (downloads.policy === "workers") return true;
  const constraint = downloads.policy === "allowlist" ? downloads.allow?.[platform] : undefined;
  return constraint !== undefined && allows(constraint, osVersion);
}

/**
 * why: ADR 0115 §2: what never downloads on a worker never downloads through a gateway: a range, an
 * image tag, a baseline, a request with no model. A request with no version has no exact one to install, and a physical
 * device never reaches a `RUNTIME_MISSING` verdict. An iOS version
 * installs only with a minor, because `16` matches only a runtime named exactly `16`.
 */
function installableVersion(waiter: FleetWaiter): string | undefined {
  const { request } = waiter;
  if (waiter.options.allowDownload !== true || neverInstalls(request)) return undefined;
  return exactVersion(request.platform, request.osVersion);
}

function neverInstalls(request: FleetWaiter["request"]): boolean {
  const pinned = request.imageTag !== undefined || request.baseline !== undefined;
  return request.model === undefined || pinned;
}

function exactVersion(platform: string, version: string | undefined): string | undefined {
  const parsed = parseOsConstraint(version ?? "");
  if (version === undefined || !parsed.ok || parsed.constraint.kind !== "exact") return undefined;
  return platform === "ios" && !version.includes(".") ? undefined : version;
}

// why: a constraint the grammar refuses allows nothing; the config check already refuses one at load.
function allows(constraint: string, version: string): boolean {
  const parsed = parseOsConstraint(constraint);
  return parsed.ok && satisfies(version, parsed.constraint);
}
