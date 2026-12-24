import type { Driver, DriverDevice } from "../driver-api/index.js";

/** why: the registry of `buildDispatcher` stores only the fake driver's `{ fakeDeviceId }` for a device, so a device the real driver made keeps its own data in that one string, and the driver gets it back on every call. */
export function inFakeDeviceData(driver: Driver): Driver {
  const packed = <Device extends DriverDevice>(device: Device): Device => ({
    ...device,
    driverData: { fakeDeviceId: JSON.stringify(device.driverData) },
  });
  const unpacked = (value: unknown): unknown => {
    const stored = (value as { driverData?: { fakeDeviceId?: unknown } } | null)?.driverData;
    return typeof stored?.fakeDeviceId === "string"
      ? { ...(value as object), driverData: JSON.parse(stored.fakeDeviceId) as unknown }
      : value;
  };
  return new Proxy(driver, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      const call = (...args: unknown[]): unknown => member.apply(target, args.map(unpacked));
      return key === "provision" || key === "makeReady"
        ? async (...args: unknown[]) => packed((await call(...args)) as DriverDevice)
        : call;
    },
  });
}
