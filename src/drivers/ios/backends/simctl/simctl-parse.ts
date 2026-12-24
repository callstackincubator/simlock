import { DriverCrashError, type ObservedRunState } from "../../../../driver-api/index.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// why: `simctl`'s `minRuntimeVersion` / `maxRuntimeVersion` encode "no bound" as 0xFFFFFF
// (255.255.255) rather than omitting the field.
export const UNBOUNDED_VERSION = 0xff_ff_ff;

export interface DeviceType {
  readonly identifier: string;
  readonly name: string;
  readonly minRuntimeVersion: number;
  readonly maxRuntimeVersion: number;
  /** why: `false` when simctl gave no usable `maxRuntimeVersion`, so `maxRuntimeVersion` is the unbounded default, not simctl's word. */
  readonly maxRuntimeVersionListed: boolean;
  readonly productFamily: string | undefined;
}

export interface Runtime {
  readonly identifier: string;
  readonly name: string;
  readonly version: string;
  readonly build?: string;
  readonly isAvailable: boolean;
  /** why: the runtime's own root folder, which a sandboxed simulator may read and run its `launchd_sim` from. */
  readonly runtimeRoot?: string;
  readonly supportedDeviceTypeIds: ReadonlySet<string>;
}

export interface SimctlCatalog {
  readonly deviceTypes: readonly DeviceType[];
  readonly runtimes: readonly Runtime[];
}

interface ParsedManagedDevice {
  readonly dataPath?: string;
  readonly name: string;
  readonly runState: ObservedRunState;
  /** why: the runtime's identifier, the key of the listing's group, which a sandboxed worker finds the simulator's `launchd_sim` program by. */
  readonly runtimeId: string;
  readonly udid: string;
}

export function parseManagedDevices(value: unknown): ParsedManagedDevice[] {
  if (!isRecord(value) || !isRecord(value.devices)) {
    throw new DriverCrashError("Invalid simctl device list JSON");
  }
  return Object.entries(value.devices).flatMap(([runtimeId, runtimeDevices]) =>
    Array.isArray(runtimeDevices)
      ? runtimeDevices.flatMap((entry) => parseManagedDevice(entry, runtimeId))
      : [],
  );
}

function parseManagedDevice(value: unknown, runtimeId: string): readonly ParsedManagedDevice[] {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.udid !== "string") {
    return [];
  }

  return [
    {
      name: value.name,
      runState: simctlRunState(value.state),
      runtimeId,
      udid: value.udid,
      ...(typeof value.dataPath === "string" ? { dataPath: value.dataPath } : {}),
    },
  ];
}

function simctlRunState(state: unknown): ObservedRunState {
  if (state === "Booted") return "running";
  if (state === "Shutdown") return "stopped";
  return "transitioning";
}

export function parseCatalog(value: unknown): SimctlCatalog {
  if (!isRecord(value) || !Array.isArray(value.devicetypes) || !Array.isArray(value.runtimes)) {
    throw new DriverCrashError(
      "Invalid simctl list JSON: expected devicetypes and runtimes arrays",
    );
  }

  const deviceTypes = value.devicetypes.flatMap(parseDeviceType);
  const runtimes = value.runtimes.flatMap(parseRuntime);

  // why: Device types come from the Xcode install itself and are never empty on a working
  // toolchain, so an empty list here means the JSON was malformed. Runtimes are different: a
  // fresh Xcode with zero simulator runtimes installed is a normal, if unusual, starting state
  // -- and it must be able to reach the download-latest path in `#resolveDefaultRuntime` rather
  // than being rejected here before any resolution is attempted.
  if (deviceTypes.length === 0) {
    throw new DriverCrashError("Invalid simctl list JSON: no usable device types");
  }

  return { deviceTypes, runtimes };
}

function parseDeviceType(value: unknown): readonly DeviceType[] {
  if (!isRecord(value) || typeof value.identifier !== "string" || typeof value.name !== "string") {
    return [];
  }

  return [
    {
      identifier: value.identifier,
      maxRuntimeVersion: versionIntOr(value.maxRuntimeVersion, UNBOUNDED_VERSION),
      maxRuntimeVersionListed: isVersionInt(value.maxRuntimeVersion),
      minRuntimeVersion: versionIntOr(value.minRuntimeVersion, 0),
      name: value.name,
      productFamily: typeof value.productFamily === "string" ? value.productFamily : undefined,
    },
  ];
}

function parseRuntime(value: unknown): readonly Runtime[] {
  if (
    !isRecord(value) ||
    typeof value.identifier !== "string" ||
    typeof value.name !== "string" ||
    typeof value.version !== "string" ||
    typeof value.isAvailable !== "boolean" ||
    !value.name.toLocaleLowerCase().startsWith("ios ")
  ) {
    return [];
  }

  return [
    {
      ...(typeof value.buildversion === "string" ? { build: value.buildversion } : {}),
      identifier: value.identifier,
      isAvailable: value.isAvailable,
      name: value.name,
      ...(typeof value.runtimeRoot === "string" ? { runtimeRoot: value.runtimeRoot } : {}),
      supportedDeviceTypeIds: parseSupportedDeviceTypeIds(value.supportedDeviceTypes),
      version: value.version,
    },
  ];
}

function versionIntOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** why: simctl packs a version into 32 bits (unbounded is 0xFFFFFFFF); anything outside is not simctl's word. */
function isVersionInt(value: unknown): boolean {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xff_ff_ff_ff
  );
}

function parseSupportedDeviceTypeIds(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) {
    return new Set();
  }
  const ids = value
    .filter(isRecord)
    .map((entry) => entry.identifier)
    .filter((identifier): identifier is string => typeof identifier === "string");
  return new Set(ids);
}
