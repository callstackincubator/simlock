import type { GatewayDownloads } from "../core/config/index.js";
import { DispatchError } from "../dispatch/index.js";
import type { FleetWaiter } from "./queue.js";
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
  const { allowDownload, osVersion } = { ...waiter.options, osVersion: waiter.request.osVersion };
  if (allowDownload !== true || osVersion === undefined) return undefined;
  if (downloads.policy !== "never") return undefined;
  const platform = waiter.request.platform;
  const command = `simlock --gateway component install ${platform} ${osVersion} --worker ${workerId ?? "<worker id>"}`;
  return new DispatchError(
    verdict.code,
    `Runtime missing for ${platform} ${osVersion}: this gateway does not let lease requests start installs; an operator can install it with: ${command}`,
    { ...verdict.details, reason: "gateway-policy" },
  );
}
