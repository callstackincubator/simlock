import type {
  DeviceTransitionUpdate,
  DriverDevice,
  VirtualDriverDevice,
} from "../driver-api/index.js";

export function virtualDriverDevice(device: DriverDevice): VirtualDriverDevice {
  return { ...device, physical: false };
}

/** why: Always writes `mode`, defaulting `undefined` to `"full"` here and nowhere else, so a stale `"slim"` cannot outlive a re-boot that did not slim. */
export function readyTransitionUpdate(readyDevice: DriverDevice): DeviceTransitionUpdate {
  return {
    address: readyDevice.address,
    driverData: readyDevice.driverData,
    mode: readyDevice.mode ?? "full",
  };
}
