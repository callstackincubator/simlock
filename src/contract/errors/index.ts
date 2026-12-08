export {
  admissionDeniedError,
  admissionFailedError,
  CODES_WITH_DECLARED_DETAILS,
  describeSchemaIssues,
  ERROR_TABLE,
  fromWireError,
  gatewayNotPresentError,
  isSimlockError,
  LEASE_LOST_EXIT_CODE,
  leaseEndedError,
  SimlockError,
} from "./errors.js";
export type { AnySimlockError, ErrorDetailsMap, SimlockErrorCode } from "./errors.js";
