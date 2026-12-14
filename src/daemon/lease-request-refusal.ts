import { isSimlockError } from "../contract/errors/index.js";
import {
  BaselineMismatchError,
  BaselineStaleError,
  UnknownBaselineError,
} from "../core/errors/index.js";
import {
  LeaseIdTakenError,
  ModeUnavailableError,
  PhysicalCapabilityMissingError,
} from "../leasing/errors/index.js";
import { DispatchError } from "../dispatch/index.js";

/** why: the refusals of a `lease.request` that carry their own details on the wire, in one place so the dispatcher's catch stays short. */
export function leaseRequestRefusal(error: unknown): DispatchError | undefined {
  if (isSimlockError(error) && error.code === "LEASE_ENDED") {
    return new DispatchError(error.code, error.message, error.details);
  }
  if (error instanceof LeaseIdTakenError) {
    return new DispatchError("LEASE_ID_TAKEN", error.message, { leaseId: error.leaseId });
  }
  if (error instanceof ModeUnavailableError) {
    return new DispatchError("MODE_UNAVAILABLE", error.message, {
      mode: error.mode,
      platform: "ios",
      served: error.served,
    });
  }
  if (error instanceof PhysicalCapabilityMissingError) {
    return new DispatchError("CAPABILITY_MISSING", error.message, {
      capabilities: error.capabilities,
    });
  }
  if (error instanceof UnknownBaselineError) {
    return new DispatchError("UNKNOWN_BASELINE", error.message, { name: error.baselineName });
  }
  if (error instanceof BaselineMismatchError) {
    return new DispatchError("BASELINE_MISMATCH", error.message, {
      baseline: error.baselineName,
      field: error.field,
    });
  }
  if (error instanceof BaselineStaleError) {
    return new DispatchError("BASELINE_STALE", error.message, {
      baseline: error.baselineName,
      reason: error.reason,
    });
  }
  return undefined;
}
