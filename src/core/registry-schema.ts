import type { Platform } from "../driver-api/index.js";
import type { SqliteSchemaOwner } from "../ports/storage/index.js";

const REGISTRY_V1 = `
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  physical INTEGER NOT NULL,
  driver_device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  model TEXT NOT NULL,
  os_version TEXT NOT NULL,
  spec_mode TEXT,
  image_tag TEXT,
  class TEXT,
  mode TEXT,
  lease_identity TEXT,
  created_at INTEGER NOT NULL,
  last_lease_ended_at INTEGER,
  ready_at INTEGER,
  shutdown_at INTEGER,
  foreign_state_detected_at INTEGER,
  foreign_provenance_detected_at INTEGER,
  recovering_since INTEGER,
  recovery_attempts INTEGER,
  deferred_reclaim_lease_id TEXT,
  quarantined_at INTEGER,
  quarantine_attempts INTEGER,
  quarantine_next_retry_at REAL,
  quarantine_cause_kind TEXT,
  quarantine_cause_stalled_state TEXT,
  quarantine_cause_message TEXT,
  address TEXT,
  reclaiming_since INTEGER,
  absent_reason TEXT
) STRICT;

CREATE TABLE device_enrolled_apps (
  device_id TEXT NOT NULL REFERENCES devices (id),
  position INTEGER NOT NULL,
  app TEXT NOT NULL,
  PRIMARY KEY (device_id, position)
) STRICT;

CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  ttl_ms REAL NOT NULL,
  ttl_deadline REAL NOT NULL,
  last_renewed_at INTEGER NOT NULL,
  id_chosen_by_requester INTEGER NOT NULL
) STRICT;

CREATE TABLE lease_requests (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  idempotency_key TEXT,
  lease_id TEXT,
  fleet_request_id TEXT,
  platform TEXT NOT NULL,
  model TEXT,
  os_version TEXT,
  mode TEXT,
  image_tag TEXT,
  class TEXT,
  physical INTEGER,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  settled_at INTEGER,
  failure_code TEXT,
  failure_message TEXT
) STRICT;

CREATE TABLE lease_grants (
  request_id TEXT PRIMARY KEY REFERENCES lease_requests (id),
  device_id TEXT NOT NULL REFERENCES devices (id),
  lease_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  ttl_ms REAL NOT NULL,
  ttl_deadline REAL NOT NULL,
  last_renewed_at INTEGER NOT NULL,
  id_chosen_by_requester INTEGER NOT NULL,
  estimated_provision_ms INTEGER NOT NULL,
  estimated_boot_ms INTEGER NOT NULL,
  estimated_reclaim_ms INTEGER NOT NULL,
  estimated_ready_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE lease_grant_environment (
  request_id TEXT NOT NULL REFERENCES lease_grants (request_id),
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (request_id, name)
) STRICT;

CREATE TABLE components (
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  PRIMARY KEY (platform, version)
) STRICT;

CREATE TABLE component_receipt (
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (platform, version, key),
  FOREIGN KEY (platform, version) REFERENCES components (platform, version)
) STRICT;
`;

const REGISTRY_V2 = `
ALTER TABLE devices ADD COLUMN baseline_name TEXT;
ALTER TABLE devices ADD COLUMN baseline_version INTEGER;
`;

const REGISTRY_V3 = `
ALTER TABLE lease_requests ADD COLUMN baseline TEXT;
`;

const REGISTRY_V4 = `
ALTER TABLE devices ADD COLUMN except_categories TEXT;
ALTER TABLE lease_requests ADD COLUMN except_categories TEXT;
`;

const REGISTRY_V5 = `
ALTER TABLE devices ADD COLUMN deleted_at INTEGER;
`;

const REGISTRY_V6 = `
CREATE TABLE ended_lease_ids (
  lease_id TEXT PRIMARY KEY,
  ended_at INTEGER NOT NULL
) STRICT;
`;

const REGISTRY_V7 = `
ALTER TABLE devices ADD COLUMN hardware_serial TEXT;
`;

const REGISTRY_V8 = `
ALTER TABLE leases ADD COLUMN run_id TEXT;
ALTER TABLE lease_requests ADD COLUMN run_id TEXT;
ALTER TABLE lease_grants ADD COLUMN run_id TEXT;
`;

const REGISTRY_V9 = `
ALTER TABLE leases ADD COLUMN label TEXT;
ALTER TABLE lease_requests ADD COLUMN label TEXT;
ALTER TABLE lease_grants ADD COLUMN label TEXT;
`;

const REGISTRY_V10 = `
ALTER TABLE lease_requests ADD COLUMN requires TEXT;
`;

const REGISTRY_V11 = `
ALTER TABLE devices ADD COLUMN tags TEXT;
`;

const REGISTRY_V12 = `
ALTER TABLE devices ADD COLUMN needs TEXT;
ALTER TABLE lease_requests ADD COLUMN needs TEXT;
`;

const REGISTRY_V13 = `
ALTER TABLE devices ADD COLUMN backend TEXT;
UPDATE devices SET backend = 'avd' WHERE platform = 'android' AND physical = 0;
`;

/** why: the backend a row with no `backend` value belongs to. Simlock 0.12.0 stores none for simulators and phones; an Android virtual row has named its own since version 13. */
function unnamedBackend(platform: Platform, physical: boolean): string | undefined {
  if (platform === "ios") return physical ? "devicectl" : "simctl";
  return physical ? "adb" : undefined;
}

/** why: the value a row holds for a backend: none where `backendFromColumn` answers it, so 0.12.0 reads the row as one of its own after a downgrade. A named row would be left out of its count of the devices on a runtime, and it would remove a runtime in use. */
export function backendColumn(
  platform: Platform,
  physical: boolean,
  backend: string | undefined,
): string | null {
  return backend === undefined || backend === unnamedBackend(platform, physical) ? null : backend;
}

/** why: ADR 0131: every device and baseline names its backend once read, whichever version wrote the row. */
export function backendFromColumn(
  platform: Platform,
  physical: boolean,
  stored: string | undefined,
): string | undefined {
  return stored ?? unnamedBackend(platform, physical);
}

export const registryOwner: SqliteSchemaOwner = {
  migrations: [
    REGISTRY_V1,
    REGISTRY_V2,
    REGISTRY_V3,
    REGISTRY_V4,
    REGISTRY_V5,
    REGISTRY_V6,
    REGISTRY_V7,
    REGISTRY_V8,
    REGISTRY_V9,
    REGISTRY_V10,
    REGISTRY_V11,
    REGISTRY_V12,
    REGISTRY_V13,
  ],
  name: "registry",
  version: 13,
};
