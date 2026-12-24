import type { BackendDeviceData, DeviceDataTable } from "../../driver-api/index.js";
import { platformDeviceDataTable } from "../platform/index.js";
import { UDID_PATTERN } from "./device-set-leftovers.js";

interface IosDeviceDataRow {
  readonly udid: string;
  readonly name: string;
  readonly device_type_id: string;
  readonly runtime_id: string;
  readonly slim_signature: string | null;
  readonly slim_mark_token: string | null;
  readonly lineage: string | null;
}

interface IosDriverData {
  readonly deviceTypeId: string;
  readonly name: string;
  readonly runtimeId: string;
  readonly slimMarkToken?: string;
  readonly slimSignature?: string;
  readonly udid: string;
  readonly lineage?: readonly string[];
}

const REQUIRED_KEYS = ["deviceTypeId", "name", "runtimeId", "udid"] as const;
const OPTIONAL_KEYS = ["slimMarkToken", "slimSignature"] as const;
const KNOWN_KEYS = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS, "lineage"]);

function isIosDriverData(value: unknown): value is IosDriverData {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => KNOWN_KEYS.has(key)) &&
    REQUIRED_KEYS.every((key) => typeof record[key] === "string") &&
    OPTIONAL_KEYS.every((key) => record[key] === undefined || typeof record[key] === "string") &&
    (record["lineage"] === undefined ||
      (Array.isArray(record["lineage"]) &&
        record["lineage"].every((udid) => typeof udid === "string" && UDID_PATTERN.test(udid))))
  );
}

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

/** why: ADR 0131 I2 and S3: the rows of a simulator in the table the platform has always had; `read` is `undefined` for a device another backend made. */
export const iosSimctlDeviceData: BackendDeviceData = {
  owns: isIosDriverData,
  read(database, deviceId) {
    const row = database
      .prepare(
        "SELECT udid, name, device_type_id, runtime_id, slim_signature, slim_mark_token, lineage FROM ios_device_data WHERE device_id = ?",
      )
      .get(deviceId) as IosDeviceDataRow | undefined;
    if (row === undefined) return undefined;
    return {
      deviceTypeId: row.device_type_id,
      name: row.name,
      runtimeId: row.runtime_id,
      ...(row.slim_mark_token === null ? {} : { slimMarkToken: row.slim_mark_token }),
      ...(row.slim_signature === null ? {} : { slimSignature: row.slim_signature }),
      ...(row.lineage === null ? {} : { lineage: JSON.parse(row.lineage) as string[] }),
      udid: row.udid,
    };
  },
  write(database, deviceId, driverData) {
    const data = driverData as IosDriverData;
    database
      .prepare(
        `INSERT INTO ios_device_data (device_id, udid, name, device_type_id, runtime_id, slim_signature, slim_mark_token, lineage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET udid = excluded.udid, name = excluded.name,
           device_type_id = excluded.device_type_id, runtime_id = excluded.runtime_id,
           slim_signature = excluded.slim_signature, slim_mark_token = excluded.slim_mark_token,
           lineage = excluded.lineage`,
      )
      .run(
        deviceId,
        data.udid,
        data.name,
        data.deviceTypeId,
        data.runtimeId,
        data.slimSignature ?? null,
        data.slimMarkToken ?? null,
        data.lineage === undefined ? null : JSON.stringify(data.lineage),
      );
  },
};

/** why: S3: the one `ios-device-data` table, whose rows are read and written by the module that owns each, so a backend the build adds brings its own data; the platform keeps the migrations and the name it had. */
export function iosDeviceDataTableOf(
  modules: readonly { readonly data?: BackendDeviceData }[],
): DeviceDataTable {
  return platformDeviceDataTable({
    data: [iosSimctlDeviceData, ...modules.flatMap((module) => (module.data ? [module.data] : []))],
    migrations: IOS_DEVICE_DATA_MIGRATIONS,
    name: "ios-device-data",
    platform: "ios",
  });
}

export const iosDeviceDataTable: DeviceDataTable = iosDeviceDataTableOf([]);
