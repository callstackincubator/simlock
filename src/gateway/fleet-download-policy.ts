import type { GatewayDownloads } from "../core/config/index.js";
import { parseOsConstraint } from "../contract/grammar/index.js";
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
  if (downloads.policy !== "never") return undefined;
  const platform = waiter.request.platform;
  const command = `simlock --gateway component install ${platform} ${osVersion} --worker ${workerId ?? "<worker id>"}`;
  return new DispatchError(
    verdict.code,
    `Runtime missing for ${platform} ${osVersion}: this gateway does not let lease requests start installs; an operator can install it with: ${command}`,
    { ...verdict.details, reason: "gateway-policy" },
  );
}

/**
 * why: ADR 0115 §2: what never downloads on a worker never downloads through a gateway: a range, an
 * image tag, a baseline, a physical device, a request with no model or no version. An iOS version
 * installs only with a minor, because `16` matches only a runtime named exactly `16`.
 */
function installableVersion(waiter: FleetWaiter): string | undefined {
  const { request } = waiter;
  if (waiter.options.allowDownload !== true || request.osVersion === undefined) return undefined;
  if (request.model === undefined || request.imageTag !== undefined) return undefined;
  if (request.baseline !== undefined || lineOf(request) === "physical") return undefined;
  const parsed = parseOsConstraint(request.osVersion);
  if (!parsed.ok || parsed.constraint.kind !== "exact") return undefined;
  return request.platform === "ios" && !request.osVersion.includes(".")
    ? undefined
    : request.osVersion;
}
