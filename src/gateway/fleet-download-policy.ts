import type { GatewayDownloads } from "../core/config/index.js";
import { parseOsConstraint, satisfies } from "../contract/grammar/index.js";
import { DispatchError } from "../dispatch/index.js";
import { lineOf, type FleetWaiter } from "./queue.js";
import type { Rejection } from "./routing/index.js";

/**
 * why: ADR 0115 §2: the gateway's policy only narrows what a worker's own `downloads.policy` allows.
 * This refuses a `RUNTIME_MISSING` verdict with a reason and the install command an operator would
 * run; it answers `undefined` for a request the verdict should reach the caller for as it is.
 */
export function refuseDownload(
  waiter: FleetWaiter,
  verdict: Rejection,
  downloads: GatewayDownloads,
  workerId: string | undefined,
): DispatchError | undefined {
  const osVersion = installableVersion(waiter);
  if (osVersion === undefined) return undefined;
  const platform = waiter.request.platform;
  const constraint = downloads.policy === "allowlist" ? downloads.allow?.[platform] : undefined;
  const allowed =
    downloads.policy === "workers" || (constraint !== undefined && allows(constraint, osVersion));
  const details = (reason: "gateway-policy" | "no-wait") => ({ ...verdict.details, reason });
  const missing = `Runtime missing for ${platform} ${osVersion}`;
  if (allowed) {
    // why: a request that may not wait cannot wait for an install, so the policy is checked first and this is what is left.
    return waiter.options.noWait === true
      ? new DispatchError(
          verdict.code,
          `${missing}: this gateway installs it only for a request that may wait; send it again without --no-wait`,
          details("no-wait"),
        )
      : undefined;
  }
  const command = `simlock --gateway component install ${platform} ${osVersion} --worker ${workerId ?? "<worker id>"}`;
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

/**
 * why: ADR 0115 §2: what never downloads on a worker never downloads through a gateway: a range, an
 * image tag, a baseline, a physical device, a request with no model or no version. An iOS version
 * installs only with a minor, because `16` matches only a runtime named exactly `16`.
 */
function installableVersion(waiter: FleetWaiter): string | undefined {
  const { request } = waiter;
  if (waiter.options.allowDownload !== true || neverInstalls(request)) return undefined;
  return exactVersion(request.platform, request.osVersion);
}

function neverInstalls(request: FleetWaiter["request"]): boolean {
  const named = request.model !== undefined && request.osVersion !== undefined;
  const pinned = request.imageTag !== undefined || request.baseline !== undefined;
  return !named || pinned || lineOf(request) === "physical";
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
