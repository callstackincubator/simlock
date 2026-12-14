import type { SqliteDatabase } from "../../../ports/storage/index.js";

/** why: what provision stores in the registry (S3) and every later verb reads back, never the engine. */
export interface RedroidDriverData {
  readonly container: string;
  readonly image: string;
  /** why: S3: the id the engine gave the image the container was created from; empty on a device observed after a restart, whose row holds it. */
  readonly imageId: string;
  readonly port: number;
  readonly serial: string;
}

/** why: S3: the second table of the Android device-data owner, added after `android_device_data`. */
export const REDROID_DEVICE_DATA_MIGRATION = `CREATE TABLE redroid_device_data (
       device_id TEXT PRIMARY KEY,
       container TEXT NOT NULL,
       port INTEGER NOT NULL,
       image TEXT NOT NULL,
       image_id TEXT NOT NULL
     ) STRICT`;

const KEYS = new Set(["container", "image", "imageId", "port", "serial"]);

/** why: the serial of a container is its loopback port, so a record that disagrees with itself is refused. */
export function isRedroidDriverData(value: unknown): value is RedroidDriverData {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => KEYS.has(key)) &&
    typeof record.container === "string" &&
    typeof record.image === "string" &&
    typeof record.imageId === "string" &&
    Number.isInteger(record.port) &&
    record.serial === `127.0.0.1:${String(record.port)}`
  );
}

export function writeRedroidDeviceData(
  database: SqliteDatabase,
  deviceId: string,
  data: RedroidDriverData,
): void {
  database
    .prepare(
      `INSERT INTO redroid_device_data (device_id, container, port, image, image_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET container = excluded.container, port = excluded.port,
         image = excluded.image, image_id = excluded.image_id`,
    )
    .run(deviceId, data.container, data.port, data.image, data.imageId);
}

/** why: `undefined` when the device has no Redroid row, so the owner can fall through to its other table. */
export function readRedroidDeviceData(
  database: SqliteDatabase,
  deviceId: string,
): RedroidDriverData | undefined {
  const row = database
    .prepare("SELECT container, port, image, image_id FROM redroid_device_data WHERE device_id = ?")
    .get(deviceId) as
    | { container: string; port: number; image: string; image_id: string }
    | undefined;
  return row === undefined
    ? undefined
    : {
        container: row.container,
        image: row.image,
        imageId: row.image_id,
        port: row.port,
        serial: `127.0.0.1:${row.port}`,
      };
}
