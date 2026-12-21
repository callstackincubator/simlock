import { isIP } from "node:net";
import { join } from "node:path";

import {
  booleanValue,
  invalidValue,
  nonEmptyString,
  objectValidator,
  positiveInteger,
  positiveNumber,
} from "../../shared/validation/index.js";
import { type DriverConfigEntry } from "../../core/config/index.js";
import type { BackendDefinition } from "../../driver-api/index.js";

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

export interface AndroidDriverConfig {
  /** why: an emulator boot may take this long, counted from its spawn, before it is given up. */
  readonly bootTimeoutMs: number;
  /**
   * why: neither an emulator nor a Redroid container follows the host's split DNS (a VPN that resolves internal hosts
   * only through its own servers), so an app in one cannot reach those hosts. The servers as validated: 1 to 4 IP
   * addresses joined by commas, since Redroid takes only addresses. Unset leaves each backend's own DNS.
   */
  readonly dnsServers?: string;
  readonly emulator: AndroidEmulatorLaunchOptions;
  /** why: ADR 0080 §1: a worker's opt-in to enrol, list and reconnect phones its adb server reaches over the network. */
  readonly networkDevices: boolean;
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

// why: ADR 0131 §5: phones on the default adb server: a backend with no virtual part, so `android.virtualDevices` never lists it and its id is no tag; a phone's record shows it.
export const adbBackendDefinition: BackendDefinition = { id: "adb", platform: "android" };

export const DEFAULT_ADB_SERVER_PORT = 5038;

export function defaultAndroidDeviceRoot(simlockHome: string): string {
  return join(simlockHome, "devices", "android");
}

const MAX_DNS_SERVERS = 4;

// why: the emulator's `-dns-server` takes at most four servers, and Redroid writes each into a static IP config, which takes only an address; an IPv6 zone id (`fe80::1%lo0`) names an interface of the host, which the device does not have.
function dnsServerAddresses(value: unknown, path: string): string {
  const expected = `1 to ${MAX_DNS_SERVERS} IPv4 or IPv6 addresses, separated by commas`;
  if (typeof value !== "string") throw invalidValue(path, expected);
  const servers = value.split(",").map((server) => server.trim());
  if (
    servers.length > MAX_DNS_SERVERS ||
    servers.some((server) => isIP(server) === 0 || server.includes("%"))
  ) {
    throw invalidValue(path, expected);
  }
  return servers.join(",");
}

/** why: the servers of a validated `android.dnsServers`, in the order the operator gave them. */
export function dnsServerList(dnsServers: string | undefined): readonly string[] | undefined {
  return dnsServers === undefined ? undefined : dnsServers.split(",");
}

export const androidDriverConfig: DriverConfigEntry<AndroidDriverConfig> = {
  platform: "android",
  settingDefaults: (simlockHome) => ({
    adbServerPort: DEFAULT_ADB_SERVER_PORT,
    deviceRoot: defaultAndroidDeviceRoot(simlockHome),
  }),
  defaults: {
    bootTimeoutMs: 300_000,
    emulator: { headless: true, gpu: "host-if-usable", audio: true, bootAnimation: true },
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
    }),
    dnsServers: dnsServerAddresses,
    networkDevices: booleanValue,
  },
};
