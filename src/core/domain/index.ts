export {
  assertVirtual,
  baselineMismatch,
  type DeviceRequirement,
  exactRequirement,
  fits,
  fitsPhysical,
  type FittableSpec,
  isSettled,
  type LeaseGrant,
  type LeaseProgress,
  type LeaseRecord,
  type LeaseRequestFailure,
  type LeaseRequestRecord,
  type LeaseRequestState,
  type LeaseTiming,
  mayBeGranted,
  noPhysicalMatch,
  type PhysicalRequest,
  readySince,
  sameSpec,
  specMode,
  type TargetRefusal,
  type TargetResolution,
  type WithoutDownload,
  transition,
  transitionEnteredAt,
  type WaitingDemand,
} from "./domain.js";
export {
  compareLeastRecentlyUsed,
  type IdleVictimScope,
  selectIdleRunningVictim,
  selectManagedVictim,
} from "./idle-order.js";
export {
  type LeaseRequestLimits,
  type LeaseRequestOutcome,
  type LeaseRequestStore,
  type NewLeaseRequest,
  newLeaseRequestId,
  newLeaseRequestRecord,
  retainedLeaseRequests,
  withNewLeaseRequest,
  withSettledLeaseRequest,
} from "./lease-request-store.js";
export { presentFields } from "./present-fields.js";
export { SerializedDecision } from "./serialized-decision.js";
export { unmetNames } from "./unmet-names.js";
