import type { DeviceOperationClaims } from "./device-operation-claims.js";
import type { PhysicalDevice, Platform } from "./domain.js";
import type { Driver, DriverRefusalReason } from "./driver.js";
import type { PhysicalEnrollmentInput, RegistrySnapshot } from "./registry.js";
import type { SerializedDecision } from "./serialized-decision.js";
import { errorMessage } from "../shared/index.js";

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

interface PhysicalEnrollmentResult {
  readonly device: PhysicalDevice;
  readonly reenrolled: boolean;
}

const PLATFORMS: readonly Platform[] = ["android", "ios"];

export interface AttachedPhones {
  readonly phones: readonly { readonly platform: Platform; readonly id: string }[];
  readonly unreadable: readonly { readonly platform: Platform; readonly message: string }[];
}

export interface PhysicalEnrollmentOptions {
  readonly claims: Pick<DeviceOperationClaims, "claim" | "tryClaim">;
  readonly decisions: Pick<SerializedDecision, "run">;
  readonly drivers: { get(platform: Platform): Driver };
  readonly physicalDeviceReady?: (deviceId: string) => void;
  readonly registry: PhysicalEnrollmentRegistry;
}

export interface PhysicalEnrollmentRegistry {
  readonly snapshot: Pick<RegistrySnapshot, "devices" | "virtualDevices">;
  enrollPhysical(input: PhysicalEnrollmentInput): Promise<PhysicalDevice>;
  reenrollPhysical(deviceId: string, input: PhysicalEnrollmentInput): Promise<PhysicalDevice>;
  setPhysicalTags(deviceId: string, tags: readonly string[]): Promise<PhysicalDevice>;
  unenrollPhysical(deviceId: string): Promise<PhysicalDevice>;
}

export class PhysicalEnrollment {
  constructor(private readonly options: PhysicalEnrollmentOptions) {}

  async add(
    platform: Platform,
    id: string,
    options?: { readonly initiator: "operator"; readonly tags?: readonly string[] },
  ): Promise<PhysicalEnrollmentResult>;
  async add(
    platform: Platform,
    id: string,
    options: { readonly initiator: "auto" },
  ): Promise<PhysicalEnrollmentResult | "skipped">;
  async add(
    platform: Platform,
    id: string,
    options: { readonly initiator: "operator" | "auto"; readonly tags?: readonly string[] } = {
      initiator: "operator",
    },
  ): Promise<PhysicalEnrollmentResult | "skipped"> {
    const { initiator, tags } = options;
    this.#refuseVirtual(platform, id);
    const driver = this.options.drivers.get(platform);
    const recordsBefore = this.#recordIds(id);
    const read = await this.#inspect(driver, platform, id);

    const claimed = await this.options.decisions.run(async () => {
      const existing = this.#enrolled(read.driverDeviceId);
      // why: a record made during the inspection, even one already removed, is the operator's word.
      if (
        initiator === "auto" &&
        [...this.#recordIds(read.driverDeviceId)].some((record) => !recordsBefore.has(record))
      ) {
        return "skipped" as const;
      }
      if (existing === undefined) {
        this.#requireOneRecord(platform, id, read);
        return {
          created: await this.options.registry.enrollPhysical({
            ...read,
            initiator,
            platform,
            ...(tags === undefined ? {} : { tags }),
          }),
        };
      }
      if (initiator === "auto") return "skipped" as const;
      if (existing.spec.platform !== platform) {
        throw new DeviceNotEnrollableError(
          platform,
          id,
          "enrolled-on-other-platform",
          `${id} is enrolled as a ${existing.spec.platform} device`,
          read.driverDeviceId,
        );
      }
      this.#requireFree(existing);
      const claim = this.options.claims.tryClaim(existing.id, "enrollment");
      if (claim === undefined) throw new DeviceBusyError(existing.driverDeviceId, "busy");
      return { claim, existing };
    });
    if (claimed === "skipped") return claimed;
    if ("created" in claimed) {
      this.options.physicalDeviceReady?.(claimed.created.id);
      return { device: claimed.created, reenrolled: false };
    }

    const { claim, existing } = claimed;
    try {
      const again = await this.#inspect(driver, platform, id, existing.driverDeviceId);
      if (again.driverDeviceId !== existing.driverDeviceId) {
        throw new PhysicalInspectionError(
          `${existing.driverDeviceId} was read again as ${again.driverDeviceId}`,
        );
      }
      const device = await this.options.decisions.run(() => {
        this.#requireOneRecord(platform, id, again);
        return this.options.registry.reenrollPhysical(existing.id, {
          ...again,
          platform,
          ...(tags === undefined ? {} : { tags }),
        });
      });
      this.options.physicalDeviceReady?.(device.id);
      return { device, reenrolled: true };
    } finally {
      claim.release();
    }
  }

  // fallow-ignore-next-line unused-class-member -- called through the dispatcher's enrollment port.
  async setTags(id: string, tags: readonly string[]): Promise<PhysicalDevice> {
    return this.options.decisions.run(() => {
      const existing = this.options.registry.snapshot.devices.find(
        (device): device is PhysicalDevice =>
          device.physical &&
          device.state !== "deleted" &&
          (device.id === id || device.driverDeviceId === id),
      );
      if (existing === undefined) {
        const virtual = this.options.registry.snapshot.virtualDevices.find(
          (device) =>
            device.state !== "deleted" && (device.id === id || device.driverDeviceId === id),
        );
        if (virtual !== undefined) throw new VirtualDeviceTagsError(id, virtual.spec.platform);
        throw new UnknownEnrolledDeviceError(id);
      }
      return this.options.registry.setPhysicalTags(existing.id, tags);
    });
  }

  // fallow-ignore-next-line unused-class-member -- called through the dispatcher's enrollment port.
  async attached(): Promise<AttachedPhones> {
    const lists = await Promise.all(
      PLATFORMS.map(async (platform) => ({
        ids: await this.options.drivers.get(platform).listAttachedPhysical(),
        platform,
      })),
    );
    const held = await this.options.decisions.run(() => this.#liveRecordIds());
    const phones = lists.flatMap(({ ids, platform }) =>
      ids.filter((id) => !held.has(id)).map((id) => ({ id, platform })),
    );
    return { phones, unreadable: [] };
  }

  #liveRecordIds(): Set<string> {
    const held = new Set<string>();
    for (const device of this.options.registry.snapshot.devices) {
      if (!device.physical || device.state === "deleted") continue;
      held.add(device.driverDeviceId);
      if (device.hardwareSerial !== undefined) held.add(device.hardwareSerial);
    }
    return held;
  }

  // fallow-ignore-next-line unused-class-member -- called through the dispatcher's enrollment port.
  async remove(id: string): Promise<PhysicalDevice> {
    return this.options.decisions.run(() => {
      const existing = this.#enrolled(id);
      if (existing === undefined) throw new UnknownEnrolledDeviceError(id);
      this.#requireFree(existing);
      return this.options.registry.unenrollPhysical(existing.id);
    });
  }

  #refuseVirtual(platform: Platform, id: string): void {
    const own = this.options.registry.snapshot.virtualDevices.find(
      (device) =>
        device.state !== "deleted" && (device.driverDeviceId === id || device.address === id),
    );
    if (own !== undefined) {
      throw new DeviceNotEnrollableError(
        platform,
        id,
        "virtual-device",
        `${id} is a simulator or emulator Simlock manages`,
      );
    }
  }

  async #inspect(
    driver: Driver,
    platform: Platform,
    id: string,
    canonicalId?: string,
  ): Promise<Omit<PhysicalEnrollmentInput, "platform">> {
    let inspection: Awaited<ReturnType<Driver["inspectPhysical"]>>;
    try {
      inspection = await driver.inspectPhysical(canonicalId ?? id);
    } catch (error: unknown) {
      throw new PhysicalInspectionError(`Reading ${id} failed: ${errorMessage(error)}`);
    }
    if (!inspection.enrollable) {
      throw new DeviceNotEnrollableError(
        platform,
        id,
        inspection.reason,
        inspection.message,
        canonicalId,
      );
    }
    return {
      apps: inspection.apps,
      class: inspection.class,
      driverDeviceId: inspection.driverDeviceId,
      model: inspection.model,
      osVersion: inspection.osVersion,
      ...(inspection.hardwareSerial === undefined
        ? {}
        : { hardwareSerial: inspection.hardwareSerial }),
    };
  }

  /** why: one phone keeps one record whatever address it is reached at; this runs under the lock at each commit, never on a stale read (ADR 0080 §2). */
  #requireOneRecord(
    platform: Platform,
    id: string,
    read: Omit<PhysicalEnrollmentInput, "platform">,
  ): void {
    const { driverDeviceId, hardwareSerial } = read;
    const holder = this.options.registry.snapshot.devices.find(
      (device): device is PhysicalDevice =>
        device.physical &&
        device.state !== "deleted" &&
        device.driverDeviceId !== driverDeviceId &&
        (device.hardwareSerial === driverDeviceId ||
          (hardwareSerial !== undefined &&
            (device.driverDeviceId === hardwareSerial ||
              device.hardwareSerial === hardwareSerial))),
    );
    if (holder === undefined) return;
    throw new DeviceNotEnrollableError(
      platform,
      id,
      "enrolled-under-other-id",
      `this phone (hardware serial ${hardwareSerial ?? driverDeviceId}) is enrolled as ${holder.driverDeviceId}; remove that record first`,
      holder.driverDeviceId,
    );
  }

  #recordIds(driverDeviceId: string): Set<string> {
    return new Set(
      this.options.registry.snapshot.devices
        .filter((device) => device.physical && device.driverDeviceId === driverDeviceId)
        .map((device) => device.id),
    );
  }

  #enrolled(canonicalId: string): PhysicalDevice | undefined {
    return this.options.registry.snapshot.devices.find(
      (device): device is PhysicalDevice =>
        device.physical && device.state !== "deleted" && device.driverDeviceId === canonicalId,
    );
  }

  #requireFree(device: PhysicalDevice): void {
    if (device.state === "leased") throw new DeviceBusyError(device.driverDeviceId, "leased");
    const held = this.options.claims.claim(device.id);
    if (device.state === "reclaiming" || held?.kind === "reclaim") {
      throw new DeviceBusyError(device.driverDeviceId, "reclaiming");
    }
    if (held !== undefined) throw new DeviceBusyError(device.driverDeviceId, "busy");
    if (device.state !== "ready" && device.state !== "quarantined" && device.state !== "absent") {
      throw new DeviceBusyError(device.driverDeviceId, "busy");
    }
  }
}
