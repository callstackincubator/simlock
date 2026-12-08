import {
  DeviceBusyError,
  DeviceNotEnrollableError,
  UnknownEnrolledDeviceError,
  VirtualDeviceTagsError,
  UnknownLeaseError,
} from "../core/errors/index.js";
import { isUnavailableInput } from "../driver-api/io/input/index.js";
import { toDriverDevice } from "../driver-api/index.js";
import { DispatchError } from "../dispatch/index.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";
import { rotationRefusal } from "./rotation-refusal.js";
import { errorMessage } from "../shared/error-message/index.js";

export class DeviceHandlers {
  constructor(private readonly options: DispatcherOptions) {}

  #leaseIsActive(leaseId: string): boolean {
    return this.options.registry.snapshot.leases.some((candidate) => candidate.id === leaseId);
  }

  readonly deviceRotate: Handler<"device.rotate"> = async (input) => {
    if (this.options.inputs === undefined) {
      throw new DispatchError("INTERNAL", "Device input is unavailable");
    }
    const lease = this.options.registry.snapshot.leases.find(
      (candidate) => candidate.id === input.leaseId,
    );
    if (lease === undefined) throw new UnknownLeaseError(input.leaseId);
    const record = this.options.registry.snapshot.devices.find(
      (candidate) => candidate.id === lease.deviceId,
    );
    if (record === undefined) throw new UnknownLeaseError(input.leaseId);
    const refusal = rotationRefusal(input.leaseId, record.spec);
    if (refusal !== undefined) throw refusal;
    try {
      const held = await this.options.inputs.leaseInput(
        input.leaseId,
        record.spec.platform,
        toDriverDevice(record),
      );
      try {
        if (isUnavailableInput(held.input)) throw new Error(held.input.unavailable);
        if (!this.#leaseIsActive(input.leaseId)) throw new UnknownLeaseError(input.leaseId);
        await held.input.send({ kind: "orientation", orientation: input.orientation });
        this.options.leases.use.touch(input.leaseId);
      } finally {
        held.release();
      }
    } catch (error) {
      if (error instanceof UnknownLeaseError) throw error;
      throw inputUnavailable(input.leaseId, error);
    }
    return { leaseId: input.leaseId, orientation: input.orientation };
  };

  /** why: ADR 0091 §1: a tag that names a module would hide that module's real state; the contract cannot know the modules. The worker's own tags are among the capability sources and name no module (config refuses it), so they are left out. */
  #refuseModuleTags(tags: readonly string[]): void {
    const module = tags.find(
      (name) =>
        !this.options.config.tags.includes(name) &&
        this.options.capabilitySources?.some((source) => source.name === name),
    );
    if (module !== undefined) {
      throw new DispatchError(
        "BAD_REQUEST",
        `tags: no module name, "${module}" names an optional module`,
      );
    }
  }

  readonly deviceAdd: Handler<"device.add"> = async (input) => {
    this.#refuseModuleTags(input.tags ?? []);
    try {
      const { device, reenrolled } = await this.#requireEnrollment().add(input.platform, input.id, {
        initiator: "operator",
        ...(input.tags === undefined ? {} : { tags: input.tags }),
      });
      return {
        appCount: device.enrolledApps.length,
        class: device.spec.class,
        driverDeviceId: device.driverDeviceId,
        id: device.id,
        model: device.spec.model,
        osVersion: device.spec.osVersion,
        platform: device.spec.platform,
        reenrolled,
        tags: [...(device.tags ?? [])],
      };
    } catch (error: unknown) {
      throw describeEnrollmentError(error);
    }
  };

  readonly deviceTag: Handler<"device.tag"> = async (input) => {
    this.#refuseModuleTags(input.tags);
    try {
      const device = await this.#requireEnrollment().setTags(input.id, input.tags);
      return { id: device.id, tags: [...(device.tags ?? [])] };
    } catch (error: unknown) {
      throw describeEnrollmentError(error);
    }
  };

  readonly deviceAttached: Handler<"device.attached"> = async () => {
    return await this.#requireEnrollment().attached();
  };

  readonly deviceRemove: Handler<"device.remove"> = async (input) => {
    try {
      const device = await this.#requireEnrollment().remove(input.id);
      return { driverDeviceId: device.driverDeviceId, id: device.id };
    } catch (error: unknown) {
      throw describeEnrollmentError(error);
    }
  };

  #requireEnrollment(): NonNullable<DispatcherOptions["enrollment"]> {
    if (this.options.enrollment === undefined) {
      throw new DispatchError("INTERNAL", "Device enrollment is unavailable");
    }
    return this.options.enrollment;
  }
}

export function describeEnrollmentError(error: unknown): unknown {
  if (error instanceof DeviceNotEnrollableError) {
    return new DispatchError("DEVICE_NOT_ENROLLABLE", error.message, {
      id: error.id,
      platform: error.platform,
      reason: error.reason,
      ...(error.canonicalId === undefined ? {} : { canonicalId: error.canonicalId }),
    });
  }
  if (error instanceof DeviceBusyError) {
    return new DispatchError("DEVICE_BUSY", error.message, {
      id: error.id,
      reason: error.reason,
    });
  }
  if (error instanceof VirtualDeviceTagsError) {
    return new DispatchError("BAD_REQUEST", error.message);
  }
  if (error instanceof UnknownEnrolledDeviceError) {
    return new DispatchError("UNKNOWN_DEVICE", error.message, { id: error.id });
  }
  return error;
}

const INPUT_REASON_MAX = 200;

function inputUnavailable(leaseId: string, error: unknown): DispatchError {
  const text = errorMessage(error);
  const reason = text === "" ? "unknown error" : text.slice(0, INPUT_REASON_MAX);
  return new DispatchError(
    "INPUT_UNAVAILABLE",
    `Lease ${leaseId}'s simulator cannot take input: ${reason}`,
    { leaseId, reason },
  );
}
