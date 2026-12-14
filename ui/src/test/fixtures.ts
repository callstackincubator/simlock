import type { BaselineEntry, SettingsRow } from "../../../src/contract/index";
import type { AttachedPhones, EnrolledPhone } from "../model/attached";
import type { ConsoleEvent } from "../model/events";
import type { InboxItem } from "../model/inbox";
import type { LeaseDetails, LeaseRecord, TokenRecord } from "../model/leases";
import type { WaitingRequest } from "../model/waiting";
import type { WorkerDevice, WorkerView } from "../model/workers";

// why: every builder returns the contract's own type, so a field the contract renames or requires
// fails the type check here instead of leaving a test asserting on a shape the daemon no longer
// sends.
// why: the time every page of a DOM test sees; `renderConsole` fixes `Date` to it.
export const NOW = Date.parse("2026-10-02T12:00:00.000Z");

const capacityEntry = { maxRunning: 6, overLimit: false, reserved: 0, running: 0 };
const platformCapacity = { ...capacityEntry, atRamBudget: false, limit: 6, used: 0, warm: 0 };

export function device(overrides: Partial<WorkerDevice> = {}): WorkerDevice {
  return {
    id: "dev_1",
    physical: false,
    servesDefaultMode: true,
    spec: { model: "iPhone 16", osVersion: "18.4", physical: false, platform: "ios" },
    state: "ready",
    ...overrides,
  } as WorkerDevice;
}

// why: `GET /v1/attached-phones` answers the phones plugged in with no record, and a platform it could not read.
export function attachedPhones(overrides: Partial<AttachedPhones> = {}): AttachedPhones {
  return { phones: [], unreadable: [], ...overrides };
}

// why: `POST /v1/devices` answers the phone it enrolled, as the daemon's `device.add` does.
export function enrolledPhone(overrides: Partial<EnrolledPhone> = {}): EnrolledPhone {
  return {
    appCount: 3,
    class: "phone",
    driverDeviceId: "00008110-001A2B3C4D5E",
    id: "dev_phone",
    model: "iPhone 15",
    osVersion: "18.5",
    platform: "ios",
    reenrolled: false,
    tags: [],
    ...overrides,
  };
}

export function lease(overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    deviceId: "dev_1",
    grantedAt: NOW - 3_600_000,
    id: "lse_1",
    idChosenByRequester: false,
    lastRenewedAt: NOW - 60_000,
    ownerId: "tok_agent",
    requesterId: "agent-a",
    ttlDeadline: NOW + 600_000,
    ttlMs: 900_000,
    ...overrides,
  };
}

export function worker(overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    capabilities: [],
    capacity: {
      android: { ...platformCapacity, limit: 0, maxRunning: 0 },
      global: { ...capacityEntry, warm: 0 },
      ios: platformCapacity,
    },
    connection: "connected",
    devices: [],
    drained: false,
    health: "running",
    id: "wrk_1",
    label: "mac-studio-01",
    lastSeenAt: NOW - 2_000,
    leases: [],
    version: "0.6.0",
    ...overrides,
  };
}

export function request(overrides: Partial<WaitingRequest> = {}): WaitingRequest {
  return {
    createdAt: NOW - 75_000,
    id: "req_1",
    queuePosition: 1,
    requesterId: "agent-b",
    spec: { model: "iPhone 16", platform: "ios" },
    stage: "queued",
    ...overrides,
  } as WaitingRequest;
}

export function token(overrides: Partial<TokenRecord> = {}): TokenRecord {
  return { createdAt: NOW - 86_400_000, id: "tok_agent", role: "agent", ...overrides };
}

export function baseline(overrides: Partial<BaselineEntry> = {}): BaselineEntry {
  return {
    mode: "full",
    model: "iPhone 16",
    name: "ios-18.4-iphone16",
    osVersion: "18.4",
    platform: "ios",
    savedAt: new Date(NOW - 3_600_000).toISOString(),
    sizeBytes: 3 * 2 ** 30,
    version: 1,
    ...overrides,
  };
}

let seq = 0;
export function event(name: string, payload: unknown = {}, overrides = {}): ConsoleEvent {
  seq += 1;
  return {
    event: name,
    id: `evt_${String(seq)}`,
    payload,
    seq,
    timestamp: NOW,
    ...overrides,
  };
}

// why: an Inbox item is the daemon's answer, so a test names the condition it wants and the worker
// it is about.
export function workerItem(
  condition: string,
  group: "Broken" | "Needs a look",
  w: WorkerView = worker(),
): InboxItem {
  return { condition, group, key: `${w.id}/${condition}`, worker: w } as InboxItem;
}

// why: `GET /v1/leases/{id}` answers what the daemon knows of one lease; the holder and the renewal
// come from its entry in the list.
export function leaseDetails(overrides: Partial<LeaseDetails> = {}): LeaseDetails {
  return {
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    device: "iPhone 16",
    deviceId: "dev_1",
    expiresAt: new Date(NOW + 600_000).toISOString(),
    id: "lse_1",
    mode: "full",
    udid: "UDID-1",
    ...overrides,
  };
}

type InboxWorker = Extract<InboxItem, { readonly worker: unknown }>["worker"];
type InboxDevice = Extract<InboxItem, { readonly device: unknown }>["device"];
type InboxLease = Extract<InboxItem, { readonly lease: unknown }>["lease"];

// why: the worker an Inbox item names is the daemon's trimmed view with two counts, not a full
// worker view.
export function inboxWorker(overrides: Partial<InboxWorker> = {}): InboxWorker {
  return {
    connection: "connected",
    drained: false,
    heldLeases: 0,
    id: "wrk_1",
    lastSeenAt: NOW - 2_000,
    leasedDevices: 0,
    ...overrides,
  };
}

export function inboxDevice(overrides: Partial<InboxDevice> = {}): InboxDevice {
  return {
    id: "dev_1",
    physical: false,
    servesDefaultMode: true,
    spec: { model: "iPhone 16", osVersion: "18.4", physical: false, platform: "ios" },
    state: "ready",
    workerId: "wrk_1",
    ...overrides,
  } as InboxDevice;
}

export function inboxLease(overrides: Partial<InboxLease> = {}): InboxLease {
  return { ...lease(), holder: "tok_agent", model: "iPhone 16", ...overrides };
}

// why: `GET /v1/settings` answers a row per key; the builder is a file-set, live number unless a test says otherwise.
export function settingsRow(overrides: Partial<SettingsRow> = {}): SettingsRow {
  return {
    apply: "live",
    default: 1_800_000,
    inFile: false,
    key: "idle.shutdownAfterMs",
    kind: "number",
    machineOnly: false,
    pending: false,
    running: 1_800_000,
    saved: 1_800_000,
    secret: false,
    ...overrides,
  };
}

export function settingsAnswer(
  rows: readonly SettingsRow[],
  overrides: { readonly fileProblem?: string; readonly consoleUrl?: string | null } = {},
) {
  return { consoleUrl: null, rows, ...overrides };
}
