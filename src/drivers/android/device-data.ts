import type { BackendDeviceData, DeviceDataTable } from "../../driver-api/index.js";
import { platformDeviceDataTable } from "../platform/index.js";

/** why: S3: the one `android-device-data` table, whose rows are read and written by the module that owns each, so a module the build adds brings its own data. */
export function androidDeviceDataTableOf(
  modules: readonly { readonly data?: BackendDeviceData }[],
): DeviceDataTable {
  return platformDeviceDataTable({
    data: modules.flatMap((module) => (module.data ? [module.data] : [])),
    migrations: [
      `CREATE TABLE android_device_data (
       device_id TEXT PRIMARY KEY,
       avd_name TEXT NOT NULL,
       config_hash TEXT NOT NULL,
       image_identity TEXT,
       port INTEGER NOT NULL,
       serial TEXT NOT NULL
     ) STRICT`,
      "ALTER TABLE android_device_data ADD COLUMN avd_home TEXT",
      // why: the containers' table came before a backend's own `tables`, so it stays a migration of this one: a migration already run is never moved.
      `CREATE TABLE redroid_device_data (
       device_id TEXT PRIMARY KEY,
       container TEXT NOT NULL,
       port INTEGER NOT NULL,
       image TEXT NOT NULL,
       image_id TEXT NOT NULL
     ) STRICT`,
    ],
    name: "android-device-data",
    platform: "android",
  });
}
