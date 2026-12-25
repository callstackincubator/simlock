export { CONSOLE_URL_MAX_LENGTH, consoleUrlField } from "./console-url.js";
export { parseDurationMs } from "./duration.js";
export {
  FOLDABLE_MODELS,
  INPUT_ORIENTATIONS,
  isRotatableModel,
  modelFamily,
  parseOrientation,
} from "./orientation.js";
export type { Orientation } from "./orientation.js";
export { compareVersions, parseOsConstraint, satisfies, zeroMinorSpelling } from "./os-range.js";
export type { OsConstraint, OsRange } from "./os-range.js";
export { usageWindow } from "./usage-window.js";
export type { UsageWindowRefusal } from "./usage-window.js";
export { downgradeRefusal, isNewerVersion, olderVersionMessage } from "./version-order.js";
