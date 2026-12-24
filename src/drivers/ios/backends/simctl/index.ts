export { SimctlBackend } from "./backend.js";
export type { SilenceFailedFact, WindowFailedFact } from "./boot-courtesies.js";
export { prepareSandbox } from "./jail-platform.js";
export { simctlForCleanup, simctlModule, simctlModuleOver } from "./module.js";
export {
  BOOTED_REFUSED_VERBS,
  BOOTED_TARGET,
  CALLER_SUPPLIED_SCOPE_FLAGS,
  REFUSED_RUNTIME_OPERATION,
  REFUSED_SIMCTL_VERBS,
  SHUTDOWN_ALL_TARGET,
  simctlPassthrough,
} from "./passthrough-rules.js";
export {
  belowDownloadFloor,
  IOS_DOWNLOAD_FLOOR_VERSION,
  IosDownloadFloorError,
  IosVersionOutOfRangeError,
} from "./runtime-versions.js";
export type { SlimmedFact, SlimSkippedFact } from "./slim-boot.js";
export { SLIM_FEATURES } from "./slim-features.js";
export { labelsFor, SLIM_CATEGORIES } from "./slim-labels.js";
export {
  iosSourceDataOwner,
  IosSourceTable,
  type SourceFile,
  type SourceRecord,
} from "./source-data.js";
