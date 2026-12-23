import type { Registry } from "../core/index.js";
import type { Platform } from "../driver-api/index.js";

export type RegistryDevices = Pick<Registry, "snapshot">;

/** why: a driver names its device by its own id (a simulator's UDID, an AVD's folder), which the registry stores only as `driverDeviceId`; every other event and log line of the device carries the registry's `id`. */
export function registryIdOf(
  registry: RegistryDevices,
  platform: Platform,
  driverDeviceId: string,
): string | undefined {
  return registry.snapshot.virtualDevices.find(
    (device) => device.spec.platform === platform && device.driverDeviceId === driverDeviceId,
  )?.id;
}

/** why: a log line names the device by the registry's id when it has one, else says the id is the driver's, so no `deviceId` field ever holds a platform id. */
export function deviceIdFields(
  registry: RegistryDevices,
  platform: Platform,
  driverDeviceId: string,
): { readonly deviceId: string } | { readonly driverDeviceId: string } {
  const deviceId = registryIdOf(registry, platform, driverDeviceId);
  return deviceId === undefined ? { driverDeviceId } : { deviceId };
}
