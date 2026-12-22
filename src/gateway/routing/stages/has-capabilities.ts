import type { RoutableRequest } from "../pipeline.js";
import type { WorkerView } from "../../worker-registry.js";
import { catalogOf, physicalMatch, unservedNames } from "../request-match.js";
import type { FilterStage } from "../pipeline.js";

export const hasCapabilities: FilterStage = {
  check(worker, request) {
    return listsAll(worker, request) ? undefined : { reason: "capability-missing" };
  },
  appliesToPhysical: true,
  kind: "filter",
};

// why: ADR 0092 §3: a virtual request is also met by the platform's virtual tags, a physical one by the tags of a fitting enrolled phone.
function listsAll(worker: WorkerView, request: RoutableRequest): boolean {
  if (request.physical === true) {
    return (
      unservedNames(worker, request).length === 0 ||
      physicalMatch(worker, request, "enrolled", true)
    );
  }
  return unservedNames(worker, request, catalogOf(worker, request)?.virtualTags ?? []).length === 0;
}
