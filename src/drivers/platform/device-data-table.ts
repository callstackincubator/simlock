import type { BackendModule, DeviceDataTable, Platform } from "../../driver-api/index.js";

/**
 * why: ADR 0131 I2 and S3: one `DeviceDataTable` for a platform, over the data of the backends that own its rows. A write goes to the first backend that owns the value, a read to the first that has a row; the platform keeps the owner it already had (its name, its migrations, so its version), and a backend's own tables sit in the owners the backend names.
 */
export function platformDeviceDataTable(options: {
  readonly platform: Platform;
  readonly name: string;
  readonly migrations: readonly string[];
  readonly modules: readonly Pick<BackendModule, "data" | "definition">[];
}): DeviceDataTable {
  const { migrations, modules, name, platform } = options;
  const data = modules.flatMap((module) => (module.data ? [module.data] : []));
  const unnamed = modules.map((module) => module.definition).filter((entry) => entry.unnamedInRows);
  const physical = unnamed.find((entry) => entry.virtual === undefined)?.id;
  const virtual = unnamed.find((entry) => entry.virtual !== undefined)?.id;
  return {
    migrations,
    name,
    read(database, deviceId) {
      for (const backend of data) {
        const found = backend.read(database, deviceId);
        if (found !== undefined) return found;
      }
      throw new Error(`No ${platform} driver data for device ${deviceId}`);
    },
    unnamedBackends: {
      ...(physical === undefined ? {} : { physical }),
      ...(virtual === undefined ? {} : { virtual }),
    },
    version: migrations.length,
    write(database, deviceId, driverData) {
      const owner = data.find((backend) => backend.owns(driverData));
      if (owner === undefined)
        throw new Error(`Invalid ${platform} driver data for device ${deviceId}`);
      owner.write(database, deviceId, driverData);
    },
  };
}
