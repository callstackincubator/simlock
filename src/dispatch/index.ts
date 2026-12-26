// why: the transport-facing dispatch kernel (ADR 0003 §2): what the socket server, HTTP and the gateway share, so none of them imports the daemon that composes them.
export {
  DispatchError,
  eventsPageAnswer,
  identityGet,
  principalAsRequester,
  runDispatch,
  usageAnswer,
  type ContractDispatcher,
  type DispatchPipeline,
  type DispatchSession,
  type ErasedHandler,
  type SeedKind,
  type SessionRelays,
} from "./dispatch.js";
export { CredentialEvents } from "./credential-events.js";
export { securityFindings } from "./security-findings.js";
export { OwnerRoutedFactBus, type OwnerRoutedFacts } from "./owner-routed-facts.js";
export {
  askAdmission,
  withoutCallerIdentity,
  type AdmissionDecision,
  type AdmissionOptions,
} from "./admission.js";
export { runUpdateCall, type UpdateControl } from "./update-control.js";
