import { unmetNames } from "../../../core/index.js";
import type { WorkerView } from "../../worker-registry.js";
import { catalogOf } from "../request-match.js";
import type { FilterStage } from "../pipeline.js";

export const hasCapabilities: FilterStage = {
  check(worker, request) {
    return listsAll(worker, request) ? undefined : { reason: "capability-missing" };
  },
  appliesToPhysical: true,
  kind: "filter",
};

// why: ADR 0092 §3: a virtual request is also met by the platform's virtual tags; a physical one never is.
function listsAll(
  worker: WorkerView,
  request: {
    readonly platform: "ios" | "android";
    readonly physical?: boolean;
    readonly requires?: readonly string[];
  },
): boolean {
  if (request.requires === undefined) return true;
  const workerCapabilities = (worker.capabilities ?? [])
    .filter((entry) => entry.state === "available")
    .map((entry) => entry.name);
  const deviceTags =
    request.physical === true ? [] : (catalogOf(worker, request)?.virtualTags ?? []);
  return unmetNames(request.requires, { deviceTags, workerCapabilities }).length === 0;
}
