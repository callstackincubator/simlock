/**
 * why: the device record and its spec, as the registry stores it and a driver reads it: the one
 * vocabulary core, leasing and every driver share, so it sits below all three.
 */
export type Platform = "ios" | "android";

/** why: the Android emulator backend, as a spec, a record and a request's `requires` name it. */
export const AVD_BACKEND = "avd";

/** why: the Redroid backend, named the same way. */
export const REDROID_BACKEND = "redroid";

/** why: a gateway loads no driver, so this list is how it tells a backend from the other names a request's `requires` holds. */
export const ANDROID_BACKENDS: readonly string[] = [AVD_BACKEND, REDROID_BACKEND];

export const DEVICE_CLASSES = [
  "phone",
  "tablet",
  "watch",
  "tv",
  "vision",
  "auto",
  "desktop",
] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];

export type DeviceMode = "slim" | "full";

/**
 * why: A simulator's or emulator's spec. `physical` is always `false` here, in memory and on every
 * spec a driver resolves; the `devices` row stores it as 0 for a virtual device.
 */
export interface VirtualSpec {
  readonly physical: false;
  readonly platform: Platform;
  readonly model: string;
  readonly osVersion: string;
  /**
   * The mode this device is planned to have: `"slim"` for a device its driver will slim, absent
   * for a full one (ADR 0007 §6). Only a driver's `resolveSpec` sets it, and only for a slim
   * request it will actually slim; `LeaseAcquisitionCoordinator` refuses it on any other request.
   * Part of spec identity (`sameSpec`), so slim and full devices never share a pool, and fixed
   * for as long as the device exists. The mode the device actually has is `DeviceRecord.mode`.
   */
  readonly mode?: "slim";
  /**
   * The image type the request named, as the driver's catalog lists it (`images[].tag`); absent
   * when the request named none. Set only by a driver's `resolveSpec`, for a request that named
   * it; `LeaseAcquisitionCoordinator` refuses a spec whose tag is not the request's. The core
   * carries it and compares it in `sameSpec`, and never reads what it means.
   */
  readonly imageTag?: string;
  /**
   * why: the Android backend that made this device (one of `ANDROID_BACKENDS`), part of spec
   * identity so devices of two backends never share a pool; absent on iOS.
   */
  readonly backend?: string;
  /**
   * why: the baseline version this device was copied from (ADR 0061 §5): part of spec identity, so
   * a plain request never gets a copy and a request for a baseline never gets another's. Absent on
   * a device not made from a baseline.
   */
  readonly baseline?: { readonly name: string; readonly version: number };
}

/** The kinds of device an admin can enrol (ADR 0022 §1). */
export type PhysicalClass = "phone" | "tablet";

/**
 * A physical device's spec (ADR 0022 §1): its platform, model, OS version and class, which is
 * recorded at enrolment and not read from a catalog. It has no mode and no image tag; they are
 * declared `undefined` so code that reads a spec's mode or tag compiles for both types.
 */
export interface PhysicalSpec {
  readonly physical: true;
  readonly platform: Platform;
  readonly model: string;
  readonly osVersion: string;
  readonly class: PhysicalClass;
  readonly mode?: undefined;
  readonly imageTag?: undefined;
  readonly backend?: undefined;
  readonly baseline?: undefined;
}

export type DeviceSpec = VirtualSpec | PhysicalSpec;

export type LeaseIdentity = "reusable" | "fresh";

type SharedState = "ready" | "leased" | "reclaiming" | "quarantined";
export type VirtualState = SharedState | "provisioning" | "shutdown" | "deleted";
export type PhysicalState = SharedState | "absent" | "deleted";
export type AbsentReason = "locked" | "untrusted" | "not-present";
export type DeviceState = VirtualState | PhysicalState;

export interface QuarantineCause {
  readonly kind: "purge-failed" | "shutdown-failed" | "delete-failed" | "stalled";
  readonly stalledState?: "provisioning" | "reclaiming" | undefined;
  readonly message?: string | undefined;
}

interface DeviceRecordFields {
  readonly id: string;
  readonly driverDeviceId: string;
  readonly driverData: unknown;
  readonly createdAt: number;
  readonly lastLeaseEndedAt?: number;
  /** why: a record written before this field existed has none and counts as ready since `createdAt`. */
  readonly readyAt?: number;
  readonly shutdownAt?: number;
  /** why: `devices.deletedRetentionMs` counts from here; the registry stamps it when a record is first written `deleted`. */
  readonly deletedAt?: number;
  readonly foreignStateDetectedAt?: number;
  readonly foreignProvenanceDetectedAt?: number;
  readonly recoveringSince?: number;
  readonly recoveryAttempts?: number;
  readonly deferredReclaimLeaseId?: string;
  /** Set on entry to `quarantined`; the wall-clock moment the first purge failed. */
  readonly quarantinedAt?: number;
  /** Failed retry count since entering quarantine (the triggering failure itself is not a retry). */
  readonly quarantineAttempts?: number;
  /** When the next purge retry is armed for, so a restarted daemon can re-arm it faithfully. */
  readonly quarantineNextRetryAt?: number;
  readonly quarantineCause?: QuarantineCause;
  /**
   * why: The driver-reported address (see `DriverDevice.address`), current as of this device's
   * last `ready` transition. Undefined for a device still `provisioning` (never made ready
   * yet) and for a device that was shut down, which has no address to reach. It becomes
   * defined the next time the device is made ready (`bootForLease`/`readyProvisionedForLease`);
   * nothing here ever guesses at a value it wasn't told.
   */
  readonly address?: string;
}

/** A simulator or emulator Simlock created in a root it owns. */
export interface VirtualDevice extends DeviceRecordFields {
  readonly physical: false;
  readonly spec: VirtualSpec;
  readonly state: VirtualState;
  readonly mode: DeviceMode;
  /** why: the categories the lease this device serves kept running (ADR 0066 §4); written in the grant commit and never cleared, since a virtual device serves one lease. */
  readonly except?: readonly string[];
  /** why: the slim features the lease this device serves needed (ADR 0105 §5); written in the grant commit whatever the mode, and never cleared. */
  readonly needs?: readonly string[];
  /** why: a record written before this field existed loads as `reusable`. */
  readonly leaseIdentity?: LeaseIdentity;
}

/** why: `mode` and `leaseIdentity` are declared `undefined` so code that reads them compiles for both types. */
export interface PhysicalDevice extends DeviceRecordFields {
  readonly physical: true;
  readonly spec: PhysicalSpec;
  readonly state: PhysicalState;
  readonly enrolledApps: readonly string[];
  /** why: a network phone's `ro.serialno`, kept so every presence read can check the address still reaches that phone (ADR 0080 §2); absent for a USB phone. */
  readonly hardwareSerial?: string;
  /** why: ADR 0092 §1: names the operator gave this phone; a lease may require them. Absent when there are none. */
  readonly tags?: readonly string[];
  readonly reclaimingSince?: number;
  readonly absentReason?: AbsentReason;
  readonly mode?: undefined;
  readonly except?: undefined;
  readonly needs?: undefined;
  readonly leaseIdentity?: undefined;
}

export type DeviceRecord = VirtualDevice | PhysicalDevice;

export interface DeviceTransitionUpdate {
  readonly address?: string;
  readonly readyAt?: number;
  readonly shutdownAt?: number;
  readonly driverData?: unknown;
  readonly mode?: DeviceMode;
  readonly osVersion?: string;
  readonly absentReason?: AbsentReason;
  readonly reclaimingSince?: number;
}
