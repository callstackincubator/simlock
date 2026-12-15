import { join } from "node:path";

import {
  booleanValue,
  nonEmptyString,
  objectValidator,
  positiveInteger,
  positiveNumber,
} from "../../shared/validation/index.js";
import { type BackendDefinition, type DriverConfigEntry } from "../../core/config/index.js";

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
  /**
   * why: the emulator does not follow the host's split DNS (a VPN that resolves internal hosts only through its own
   * servers), so an app in it cannot reach those hosts; `-dns-server` gives it the servers. Unset leaves the host's.
   */
  readonly dnsServer?: string;
}

export interface AndroidDriverConfig {
  /** why: an emulator boot may take this long, counted from its spawn, before it is given up. */
  readonly bootTimeoutMs: number;
  readonly emulator: AndroidEmulatorLaunchOptions;
  /** why: ADR 0080 §1: a worker's opt-in to enrol, list and reconnect phones its adb server reaches over the network. */
  readonly networkDevices: boolean;
}

// why: the emulator backend's light half (ADR 0102 §1): the one backend that takes an image tag.
export const avdBackendDefinition: BackendDefinition = {
  id: "avd",
  imageTags: true,
  platform: "android",
};

export const DEFAULT_ADB_SERVER_PORT = 5038;

export function defaultAndroidDeviceRoot(simlockHome: string): string {
  return join(simlockHome, "devices", "android");
}

export const androidDriverConfig: DriverConfigEntry<AndroidDriverConfig> = {
  platform: "android",
  settingDefaults: (simlockHome) => ({
    adbServerPort: DEFAULT_ADB_SERVER_PORT,
    deviceRoot: defaultAndroidDeviceRoot(simlockHome),
  }),
  defaults: {
    bootTimeoutMs: 300_000,
    emulator: { headless: false, gpu: "host-if-usable", audio: true, bootAnimation: true },
    networkDevices: false,
  },
  validators: {
    bootTimeoutMs: positiveNumber,
    emulator: objectValidator({
      headless: booleanValue,
      gpu: nonEmptyString,
      audio: booleanValue,
      bootAnimation: booleanValue,
      cores: positiveInteger,
      dnsServer: nonEmptyString,
    }),
    networkDevices: booleanValue,
  },
};
