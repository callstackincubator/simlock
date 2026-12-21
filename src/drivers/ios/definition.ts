import { join } from "node:path";

import {
  booleanValue,
  invalidValue,
  objectValidator,
  positiveInteger,
  positiveNumber,
  stringArray,
  type Validator,
} from "../../shared/validation/index.js";
import { type DriverConfigEntry } from "../../core/config/index.js";
import type { BackendDefinition } from "../../driver-api/index.js";

// why: ADR 0131 §4: the simulator backend, the iOS platform's default: the one backend that makes virtual devices, and none takes an image tag. Its component ids are the runtime versions, as the platform has always named them.
export const simctlBackendDefinition: BackendDefinition = {
  default: true,
  id: "simctl",
  platform: "ios",
  virtual: {
    components: {
      idFor: (version) => version,
      owns: () => true,
      ownsReceipt: () => true,
      versionOf: (component) => component,
    },
    imageTags: false,
  },
};

// why: ADR 0131 §5: a backend with no virtual part is always on, so `ios.virtualDevices` never lists it and its id is no tag; an iPhone's record shows it.
export const devicectlBackendDefinition: BackendDefinition = { id: "devicectl", platform: "ios" };

export interface IosDriverConfig {
  readonly slim: {
    /** why: undefined disables every category the driver knows. */
    readonly categories?: readonly string[];
    /** why: services a slim device keeps running whatever the categories turn off (ADR 0083 §2). */
    readonly include?: readonly string[];
    /** why: services a slim device turns off beside the categories (ADR 0083 §2). */
    readonly exclude?: readonly string[];
    /** why: a slim device gets its own boot deadline, because CI runners are slow. */
    readonly bootTimeoutMs: number;
  };
  readonly full: {
    /** why: a full simulator boot (and a recovery or seed boot) may take this long before it is given up. */
    readonly bootTimeoutMs: number;
  };
  readonly simulator: {
    /** why: `false` sets each simulator's volume to 0 after every boot. */
    readonly audio: boolean;
    /** why: a `simctl clone` or `simctl create` of a whole simulator may take this long before the driver stops waiting. */
    readonly createTimeoutMs: number;
    /** why: `false` shows each simulator Simlock boots in DeviceHub or Simulator.app; it needs `drivers.ios.deviceSet: default`. */
    readonly headless: boolean;
    /** why: ADR 0117: this many simulator boots run together; the rest wait their turn, first come first served. Optional so a caller that writes a whole section stays valid. */
    readonly maxConcurrentBoots?: number;
  };
  readonly sandbox: {
    /** why: ADR 0103 §1: a worker sandboxes every simulator it leases only when its operator turns this on. */
    readonly enabled: boolean;
    /** why: the loopback ports a sandboxed simulator may reach once a lease's `reverse` opens one (ADR 0103 §6). */
    readonly reversePorts: readonly number[];
  };
}

const DEFAULT_REVERSE_PORTS = [3000, 4200, 5173, 8080, 8081, 8097, 19000, 19001, 19002, 19006];
const MAX_REVERSE_PORTS = 100;
const MAX_PORT = 65_535;

/** why: ADR 0103 §6: the ports are whole numbers the profile text is built from, so nothing else may reach it; a repeat is kept once. */
const reversePorts: Validator = (value, path) => {
  const expected = `at most ${String(MAX_REVERSE_PORTS)} whole numbers from 1 to ${String(MAX_PORT)}`;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REVERSE_PORTS) {
    throw invalidValue(path, expected);
  }
  const ports = value as unknown[];
  if (
    !ports.every(
      (port) => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= MAX_PORT,
    )
  ) {
    throw invalidValue(path, expected);
  }
  return [...new Set(ports as number[])];
};

export function defaultIosDeviceRoot(simlockHome: string): string {
  return join(simlockHome, "devices", "ios");
}

export const iosDriverConfig: DriverConfigEntry<IosDriverConfig> = {
  platform: "ios",
  // why: Xcode's own set (`default`) has no owned root, so it shows no deviceRoot.
  settingDefaults: (simlockHome, settings) =>
    settings["deviceSet"] === "default"
      ? {}
      : { deviceRoot: defaultIosDeviceRoot(simlockHome), deviceSet: "simlock" },
  defaults: {
    slim: { bootTimeoutMs: 600_000 },
    full: { bootTimeoutMs: 300_000 },
    simulator: { audio: true, createTimeoutMs: 30_000, headless: true, maxConcurrentBoots: 1 },
    sandbox: { enabled: false, reversePorts: DEFAULT_REVERSE_PORTS },
  },
  // why: ADR 0083 §1: the two lists are checked on the merged config, because the file and the overrides are validated one layer at a time.
  check: (section: IosDriverConfig) => {
    const { exclude = [], include = [] } = section.slim;
    const both = [...new Set(include.filter((name) => exclude.includes(name)))].sort();
    if (both.length > 0) {
      throw invalidValue("ios.slim", `no service in both include and exclude (${both.join(", ")})`);
    }
  },
  validators: {
    slim: objectValidator({
      categories: stringArray,
      bootTimeoutMs: positiveNumber,
      include: stringArray,
      exclude: stringArray,
    }),
    full: objectValidator({ bootTimeoutMs: positiveNumber }),
    simulator: objectValidator({
      audio: booleanValue,
      createTimeoutMs: positiveNumber,
      headless: booleanValue,
      maxConcurrentBoots: positiveInteger,
    }),
    sandbox: objectValidator({ enabled: booleanValue, reversePorts }),
  },
};
