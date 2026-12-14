import type { DriverRefusalReason, Platform } from "../../driver-api/index.js";

export type DeviceNotEnrollableReason =
  | DriverRefusalReason
  | "enrolled-on-other-platform"
  | "enrolled-under-other-id";

export class DeviceNotEnrollableError extends Error {
  constructor(
    readonly platform: Platform,
    readonly id: string,
    readonly reason: DeviceNotEnrollableReason,
    message: string,
    readonly canonicalId?: string,
  ) {
    super(message);
    this.name = "DeviceNotEnrollableError";
  }
}

export class DeviceBusyError extends Error {
  constructor(
    readonly id: string,
    readonly reason: "leased" | "reclaiming" | "busy",
  ) {
    super(
      reason === "leased"
        ? `${id} is leased: release it first`
        : reason === "reclaiming"
          ? `${id} is being reclaimed: try again when it finishes`
          : `${id} is busy with another operation: try again in a moment`,
    );
    this.name = "DeviceBusyError";
  }
}

export class UnknownEnrolledDeviceError extends Error {
  constructor(readonly id: string) {
    super(`${id} is not an enrolled device`);
    this.name = "UnknownEnrolledDeviceError";
  }
}

export class VirtualDeviceTagsError extends Error {
  constructor(
    readonly id: string,
    readonly platform: Platform,
  ) {
    super(`${id} is a virtual device; its tags come from ${platform}.virtualTags`);
    this.name = "VirtualDeviceTagsError";
  }
}

export class PhysicalInspectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhysicalInspectionError";
  }
}

export class NoDriverError extends Error {
  constructor(readonly platform: Platform) {
    super(`No driver registered for platform: ${platform}`);
    this.name = "NoDriverError";
  }
}

export class UnknownPassthroughToolError extends Error {
  constructor(readonly tool: string) {
    super(`No driver provides a ${tool} passthrough`);
    this.name = "UnknownPassthroughToolError";
  }
}
