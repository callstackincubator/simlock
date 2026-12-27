import type { DriverConfigEntry } from "../../../../core/config/index.js";
import type { BackendDefinition } from "../../../../driver-api/index.js";
import { booleanValue } from "../../../../shared/validation/index.js";

// why: ADR 0131 §5: phones on the default adb server: a backend with no virtual part, so `android.virtualDevices` never lists it and its id is no tag; a phone's record shows it.
export const adbBackendDefinition: BackendDefinition = {
  id: "adb",
  platform: "android",
  unnamedInRows: true,
};

/** why: the phone backend's own key of the `android` section. */
export interface AdbDriverConfig {
  /** why: ADR 0080 §1: a worker's opt-in to enrol, list and reconnect phones its adb server reaches over the network. */
  readonly networkDevices: boolean;
}

export const adbDriverConfig: DriverConfigEntry<AdbDriverConfig> = {
  defaults: { networkDevices: false },
  platform: "android",
  validators: { networkDevices: booleanValue },
};

/** why: the `android` section whole carries the phones' setting, off when the section has none. */
export function networkDevicesOf(section: object | undefined): boolean {
  return (section as Partial<AdbDriverConfig> | undefined)?.networkDevices ?? false;
}
