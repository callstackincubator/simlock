import type { DeviceDataTable } from "../../driver-api/index.js";
import type { AndroidDriverData } from "./data.js";
import {
  isRedroidDriverData,
  readRedroidDeviceData,
  REDROID_DEVICE_DATA_MIGRATION,
  writeRedroidDeviceData,
} from "./redroid/index.js";

interface AndroidDeviceDataRow {
  readonly avd_name: string;
  readonly config_hash: string;
  readonly image_identity: string | null;
  readonly port: number;
  readonly serial: string;
  readonly avd_home: string | null;
}

const STRING_KEYS = ["avdName", "configHash", "serial"] as const;
const KNOWN_KEYS = new Set<string>([...STRING_KEYS, "avdHome", "imageIdentity", "port"]);

function isAndroidDeviceData(value: unknown): value is AndroidDriverData {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => KNOWN_KEYS.has(key)) &&
    STRING_KEYS.every((key) => typeof record[key] === "string") &&
    Number.isInteger(record.port) &&
    (record.imageIdentity === undefined || typeof record.imageIdentity === "string") &&
    (record.avdHome === undefined || typeof record.avdHome === "string")
  );
}

export const androidDeviceDataTable: DeviceDataTable = {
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
    REDROID_DEVICE_DATA_MIGRATION,
  ],
  name: "android-device-data",
  read(database, deviceId) {
    const row = database
      .prepare(
        "SELECT avd_name, avd_home, config_hash, image_identity, port, serial FROM android_device_data WHERE device_id = ?",
      )
      .get(deviceId) as AndroidDeviceDataRow | undefined;
    if (row === undefined) {
      const redroid = readRedroidDeviceData(database, deviceId);
      if (redroid === undefined) throw new Error(`No android driver data for device ${deviceId}`);
      return redroid;
    }
    return {
      ...(row.avd_home === null ? {} : { avdHome: row.avd_home }),
      avdName: row.avd_name,
      configHash: row.config_hash,
      ...(row.image_identity === null ? {} : { imageIdentity: row.image_identity }),
      port: row.port,
      serial: row.serial,
    };
  },
  version: 3,
  write(database, deviceId, driverData) {
    if (isRedroidDriverData(driverData)) {
      writeRedroidDeviceData(database, deviceId, driverData);
      return;
    }
    if (!isAndroidDeviceData(driverData)) {
      throw new Error(`Invalid android driver data for device ${deviceId}`);
    }
    const data = driverData;
    database
      .prepare(
        `INSERT INTO android_device_data (device_id, avd_name, avd_home, config_hash, image_identity, port, serial)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET avd_name = excluded.avd_name, avd_home = excluded.avd_home,
           config_hash = excluded.config_hash, image_identity = excluded.image_identity,
           port = excluded.port, serial = excluded.serial`,
      )
      .run(
        deviceId,
        data.avdName,
        data.avdHome ?? null,
        data.configHash,
        data.imageIdentity ?? null,
        data.port,
        data.serial,
      );
  },
};
