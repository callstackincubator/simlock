// why: Hand-declared rather than imported from src/driver-api/driver.ts, to keep this file free of
// value-level coupling to the src tree and to show the JSON script format at a glance.

export type FakeDriverPlatform = "ios" | "android";

type DeviceClass = "phone" | "tablet" | "watch" | "tv" | "vision" | "auto" | "desktop";

export type FakeDriverOperation =
  | "resolveSpec"
  | "findComponent"
  | "availableComponents"
  | "componentFootprint"
  | "installComponent"
  | "provision"
  | "makeReady"
  | "reclaim"
  | "shutdown"
  | "destroy"
  | "listManaged"
  | "listCatalog"
  | "listComponents"
  | "removeComponent"
  | "revalidateRoot"
  | "inspectPhysical"
  | "listPresentPhysical"
  | "listAttachedPhysical"
  | "uninstall"
  | "saveSource";

export type FakeDriverEstimateOperation = "provision" | "boot" | "reclaim";

export type FakeDriverErrorSpec =
  | { readonly type: "RuntimeMissingError"; readonly osVersion?: string }
  | { readonly type: "UnknownModelError"; readonly model?: string }
  | { readonly type: "BootTimeoutError"; readonly deviceId?: string }
  | { readonly type: "DriverCrashError"; readonly message?: string }
  | { readonly type: "generic"; readonly message?: string };

export type FakeDriverRefusalReason =
  | "not-connected"
  | "network-only"
  | "untrusted"
  | "developer-mode-off"
  | "os-too-old"
  | "unsupported-kind"
  | "locked"
  | "unreadable"
  | "virtual-device";

export interface ScriptedPhysicalDevice {
  readonly ids: readonly string[];
  readonly model?: string;
  readonly osVersion?: string;
  readonly class?: "phone" | "tablet";
  readonly apps?: readonly string[];
  readonly installedApps?: readonly string[];
  readonly hardwareSerial?: string;
  /** why: I8/X16: the backend a platform driver names on this phone's inspection; a fake that names none has no backends. */
  readonly backend?: string;
  readonly present?: boolean;
  readonly absentReason?: "locked" | "untrusted" | "not-present";
  readonly refusal?: { readonly reason: FakeDriverRefusalReason; readonly message: string };
}

export type ScriptedRunState = "running" | "stopped" | "transitioning";

export interface ScriptedMark {
  readonly durable?: string;
  readonly erasable?: string;
  readonly erasableReadable?: boolean;
}

export interface ScriptedObservedDevice {
  readonly deviceId: string;
  readonly runState: ScriptedRunState;
  readonly mark?: ScriptedMark;
}

export interface ScriptedProcessEntry {
  readonly deviceId: string;
}

export interface ScriptedManagedReality {
  readonly devices?: readonly ScriptedObservedDevice[];
  readonly processes?: readonly ScriptedProcessEntry[];
}

export interface FakeDriverPlatformScript {
  readonly knownModels?: readonly string[];
  readonly availableOsVersions?: readonly string[];
  /**
   * why: The OS versions this fake can slim. A slim request on one of them resolves to a slim spec,
   * and a prepare boot of a slim-spec device reports `mode: "slim"`. Absent: every request
   * resolves to a full spec and no boot reports a mode, as a driver that does not slim.
   */
  readonly slimmableOsVersions?: readonly string[];
  /**
   * why: Makes the slim pass fail: a prepare boot of a slim-spec device reports `mode: "full"`, as
   * the iOS driver does when it cannot slim a device it planned to. Needs `slimmableOsVersions`.
   */
  readonly slimPassFails?: boolean;
  /**
   * why: What `listCatalog` reports a model pairs with. A model left out pairs with every available
   * version, which is also the default for every model.
   */
  readonly modelRuntimes?: Readonly<Record<string, readonly string[]>>;
  readonly modelAliases?: Readonly<Record<string, readonly string[]>>;
  readonly defaultModels?: Readonly<Partial<Record<DeviceClass, readonly string[]>>>;
  readonly modelClasses?: Readonly<Record<string, DeviceClass>>;
  readonly customModels?: readonly string[];
  /**
   * why: What `listCatalog` reports as installed images; the field is absent unless set. A request
   * naming an image tag resolves only to a runtime listed here with that tag.
   */
  readonly images?: readonly {
    readonly runtime: string;
    readonly tag: string;
    readonly abi: string;
  }[];
  readonly toolVersions?: readonly {
    readonly name: string;
    readonly version: string;
    readonly build?: string;
  }[];
  readonly installProgress?: readonly number[];
  /** why: what an install says it needs on the disk of the temporary folder; absent: it reserves nothing. */
  readonly componentBytes?: number;
  /** why: what the vendor lists, on the disk of the temporary folder; the fake says which are installed. Absent: it lists nothing. */
  readonly offeredComponents?: readonly {
    readonly version: string;
    readonly bytes: number;
    readonly estimated: boolean;
  }[];
  readonly offerNotices?: readonly string[];
  readonly componentSizes?: Readonly<Record<string, number>>;
  readonly foreignDevices?: Readonly<Record<string, number>>;
  readonly removalResidue?: string;
  readonly latencyMs?: Partial<Record<FakeDriverOperation, number>>;
  readonly estimateMs?: Partial<Record<FakeDriverEstimateOperation, number>>;
  readonly failures?: Partial<Record<FakeDriverOperation, FakeDriverErrorSpec>>;
  readonly managedReality?: ScriptedManagedReality;
  readonly physicalDevices?: readonly ScriptedPhysicalDevice[];
  readonly leaseEnvironment?: Readonly<Record<string, string>>;
  /**
   * why: Overrides the `address` a `makeReady` boot returns (the script is re-read fresh on every
   * call, so a test can change this between two boots of the same device to simulate the real
   * drivers reassigning it -- e.g. Android's console port on a `shutdown` -> boot cycle).
   * Defaults to `<deviceId>-address`.
   */
  readonly address?: string;
  // why: the browser lane has no simulator to film, so a script names a stand-in program that writes
  // the capture envelope; unset, this platform's screen is unavailable, as on a host whose capture
  // program was never built.
  readonly screenCaptureCommand?: string;
  readonly missingPrerequisites?: readonly {
    readonly prerequisite: string;
    readonly message: string;
    readonly remedy: string;
  }[];
}

export interface FakeDriverScript {
  readonly ios?: FakeDriverPlatformScript;
  readonly android?: FakeDriverPlatformScript;
}

export interface FakeDriverLogEntry {
  readonly timestampMs: number;
  readonly platform: FakeDriverPlatform;
  readonly operation: FakeDriverOperation;
  readonly arguments: readonly unknown[];
}

export const DEFAULT_SCRIPT_ENV = "SIMLOCK_FAKE_DRIVER_SCRIPT";
export const DEFAULT_LOG_ENV = "SIMLOCK_FAKE_DRIVER_LOG";
export const DEFAULT_PLATFORMS_ENV = "SIMLOCK_FAKE_DRIVER_PLATFORMS";
