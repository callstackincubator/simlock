import type { DeviceMode } from "../driver-api/index.js";

/** why: ADR 0133 §4: the iOS modes this worker serves now, read at each use: `ios.modes` without `slim` while the program that slims simulators cannot run. `served` is empty when `ios.modes` lists only `slim` then. */
export interface IosModes {
  readonly served: readonly DeviceMode[];
  /** why: the reason, as a sentence part ("simslim could not run (...)"), when `ios.modes` lists `slim` and it is not served. */
  readonly slimUnavailable: string | undefined;
}
