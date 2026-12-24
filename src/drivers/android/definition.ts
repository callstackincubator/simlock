import { isIP } from "node:net";
import { join } from "node:path";

import { invalidValue, positiveNumber } from "../../shared/validation/index.js";
import { type DriverConfigEntry } from "../../core/config/index.js";

/** why: the keys of the `android` section the platform itself reads; a backend's own keys are declared in its definition file. */
export interface AndroidDriverConfig {
  /** why: an emulator boot may take this long, counted from its spawn, before it is given up. */
  readonly bootTimeoutMs: number;
  /**
   * why: neither an emulator nor a Redroid container follows the host's split DNS (a VPN that resolves internal hosts
   * only through its own servers), so an app in one cannot reach those hosts. The servers as validated: 1 to 4 IP
   * addresses joined by commas, since Redroid takes only addresses. Unset leaves each backend's own DNS.
   */
  readonly dnsServers?: string;
}

/** why: the `android` section whole, as the daemon hands it over: the platform's keys typed, each backend's own under its key, which that backend reads. */
export type AndroidSection = Partial<AndroidDriverConfig> & Readonly<Record<string, unknown>>;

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
  },
  validators: {
    bootTimeoutMs: positiveNumber,
    dnsServers: dnsServerAddresses,
  },
};
