import type { DriverConfigEntry } from "../../../../core/config/index.js";
import type { BackendDefinition } from "../../../../driver-api/index.js";
import {
  booleanValue,
  nonEmptyString,
  objectValidator,
  positiveInteger,
} from "../../../../shared/validation/index.js";

/**
 * why: How this machine's emulators are launched (`android.emulator` in config). Operator-only: it
 * reaches the driver at construction and never from a lease request. Only these settings
 * exist, each mapped to one fixed emulator flag by `emulatorLaunchFlags`, so config cannot add
 * `-port`, a different AVD home, or any other argument that would break containment.
 */
export interface AndroidEmulatorLaunchOptions {
  readonly headless: boolean;
  /** why: an emulator GPU mode; `"auto"` leaves the emulator's own default, and `"host-if-usable"` (the default) is Simlock's own and is never passed to the emulator (ADR 0120 §4). */
  readonly gpu: string;
  readonly audio: boolean;
  readonly bootAnimation: boolean;
  /** why: the CPU cores of every emulator made from now on; unset leaves the profile's own count. */
  readonly cores?: number;
}

// why: the emulator backend's light half (ADR 0102 §1): the one backend that takes an image tag.
export const avdBackendDefinition: BackendDefinition = {
  default: true,
  id: "avd",
  platform: "android",
  virtual: {
    // why: ADR 0131 §4: the default backend's component ids are the versions no other backend owns, so its SDK system images are named by their version alone.
    components: {
      idFor: (version) => version,
      owns: () => true,
      ownsReceipt: () => true,
      versionOf: (component) => component,
    },
    imageTags: true,
  },
};

/** why: the emulator backend's own keys of the `android` section. */
export interface AvdDriverConfig {
  readonly emulator: AndroidEmulatorLaunchOptions;
}

export const avdDriverConfig: DriverConfigEntry<AvdDriverConfig> = {
  defaults: {
    emulator: { headless: true, gpu: "host-if-usable", audio: true, bootAnimation: true },
  },
  platform: "android",
  validators: {
    emulator: objectValidator({
      headless: booleanValue,
      gpu: nonEmptyString,
      audio: booleanValue,
      bootAnimation: booleanValue,
      cores: positiveInteger,
    }),
  },
};

/** why: the `android` section whole carries the emulator's settings under its own key; a section without them launches with the defaults. */
export function emulatorLaunchOf(section: object | undefined): AndroidEmulatorLaunchOptions {
  return (
    (section as Partial<AvdDriverConfig> | undefined)?.emulator ?? avdDriverConfig.defaults.emulator
  );
}
