import type { BackendDeviceData, DeviceDataTable } from "../../driver-api/index.js";
import { platformDeviceDataTable } from "../platform/index.js";

const IOS_DEVICE_DATA_MIGRATIONS: readonly string[] = [
  `CREATE TABLE ios_device_data (
       device_id TEXT PRIMARY KEY,
       udid TEXT NOT NULL,
       name TEXT NOT NULL,
       device_type_id TEXT NOT NULL,
       runtime_id TEXT NOT NULL,
       slim_signature TEXT,
       slim_mark_token TEXT
     ) STRICT`,
  // why: ADR 0076: the lineage of the source this device was copied from, kept so a save knows it without reading the copy; null on a device made before.
  "ALTER TABLE ios_device_data ADD COLUMN lineage TEXT",
];

/** why: S3: the one `ios-device-data` table, whose rows are read and written by the module that owns each, so a backend the build adds brings its own data; the platform keeps the migrations and the name it had. */
export function iosDeviceDataTableOf(
  modules: readonly { readonly data?: BackendDeviceData }[],
): DeviceDataTable {
  return platformDeviceDataTable({
    data: modules.flatMap((module) => (module.data ? [module.data] : [])),
    migrations: IOS_DEVICE_DATA_MIGRATIONS,
    name: "ios-device-data",
    platform: "ios",
  });
}
