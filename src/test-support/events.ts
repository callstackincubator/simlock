import type { CapacityFiguresPayload, EventMap, EventName, StampedEnvelope } from "../bus/index.js";

const FIGURES: CapacityFiguresPayload = { running: 0, maxRunning: 1, reserved: 0, warm: 0 };

// why: one default per required field of every event, typed by `EventMap`, so a required field
// added there fails to compile here and nowhere else; a test names only the fields it depends on.
const DEFAULT_PAYLOADS: { readonly [Event in EventName]: EventMap[Event] } = {
  "lease.requested": {
    requestId: "req_test",
    requestSpec: {},
    requester: "test",
    waitPolicy: "wait",
  },
  "lease.queued": { requestId: "req_test", queuePosition: 1 },
  "lease.granted": {
    leaseId: "lse_test",
    deviceId: "dev_test",
    requester: "test",
    requestId: "req_test",
    source: "warm",
    platform: "ios",
  },
  "lease.renewed": { leaseId: "lse_test", newDeadline: 0 },
  "lease.released": {
    leaseId: "lse_test",
    deviceId: "dev_test",
    reason: "explicit",
    ownerId: "test",
  },
  "lease.expired": { leaseId: "lse_test", deviceId: "dev_test", ownerId: "test" },
  "lease.rejected": {
    requestId: "req_test",
    requester: "test",
    requestSpec: {},
    reason: "timeout",
  },
  "lease.declined": {
    requestId: "req_test",
    fleetRequestId: "freq_test",
    requester: "test",
    requestSpec: {},
    reason: "timeout",
  },
  "request.granted": {
    requestId: "req_test",
    worker: "wrk_test",
    leaseId: "lse_test",
    workerLeaseId: "lse_worker_test",
  },
  "capacity.changed": { ios: FIGURES, android: FIGURES, global: FIGURES },
  "queue.changed": { depth: 0 },
  "device.provisioned": { deviceId: "dev_test", spec: {}, driver: "fake", duration: 0 },
  "device.ready": { deviceId: "dev_test", bootDuration: 0, platform: "ios" },
  "device.reclaimed": { deviceId: "dev_test", strategy: "erase", duration: 0 },
  "device.purge-failed": {
    deviceId: "dev_test",
    leaseId: "lse_test",
    attemptedStrategy: "erase",
    duration: 0,
    error: "test",
  },
  "device.crash-detected": {
    deviceId: "dev_test",
    leaseId: "lse_test",
    platform: "ios",
    observed: "shutdown",
  },
  "device.recovered": {
    deviceId: "dev_test",
    leaseId: "lse_test",
    attempts: 1,
    duration: 0,
    platform: "ios",
  },
  "device.recovery-failed": {
    deviceId: "dev_test",
    leaseId: "lse_test",
    attempts: 1,
    reason: "test",
    error: "test",
    platform: "ios",
  },
  "device.quarantined": {
    deviceId: "dev_test",
    maxRetries: 3,
    nextRetryAt: 0,
    platform: "ios",
    kind: "purge-failed",
  },
  "device.absence-detected": {
    deviceId: "dev_test",
    previousState: "ready",
    absentReason: "not-present",
  },
  "device.returned": { deviceId: "dev_test", osVersion: "18.0" },
  "device.quarantine-recovered": {
    deviceId: "dev_test",
    attempts: 1,
    strategy: "erase",
    platform: "ios",
  },
  "device.quarantine-abandoned": { deviceId: "dev_test", attempts: 3, platform: "ios" },
  "device.quarantine-stranded": {
    deviceId: "dev_test",
    attempts: 3,
    error: "test",
    platform: "ios",
  },
  "device.orphan-purged": { driverDeviceId: "drv_test", platform: "ios", deviceRoot: "/test" },
  "device.shutdown": { deviceId: "dev_test", initiator: "test" },
  "device.deleted": { deviceId: "dev_test", initiator: "test", physical: false },
  "device.enrolled": {
    deviceId: "dev_test",
    platform: "ios",
    driverDeviceId: "drv_test",
    model: "iPhone",
    osVersion: "18.0",
    class: "phone",
    appCount: 0,
    reenrolled: false,
    initiator: "operator",
    tags: [],
  },
  "device.tags-changed": { deviceId: "dev_test", platform: "ios", tags: [] },
  "device.slimmed": {
    deviceId: "dev_test",
    address: "dev_test",
    platform: "ios",
    categories: [],
    labelCount: 0,
    durationMs: 0,
    signature: "test",
    unknownLabels: [],
  },
  "component.install-started": { platform: "ios", componentId: "18.0" },
  "component.installed": {
    platform: "ios",
    componentId: "18.0",
    version: "18.0",
    alreadyPresent: false,
    durationMs: 0,
  },
  "component.install-failed": {
    platform: "ios",
    componentId: "18.0",
    durationMs: 0,
    error: "test",
  },
  "component.removed": {
    platform: "ios",
    componentId: "18.0",
    version: "18.0",
    requesterId: "test",
  },
  "baseline.saved": {
    name: "test",
    version: 1,
    platform: "ios",
    model: "iPhone",
    osVersion: "18.0",
    mode: "full",
    leaseId: "lse_test",
    requesterId: "test",
  },
  "seed.settle-started": {
    platform: "ios",
    model: "iPhone",
    osVersion: "18.0",
    sourceId: "src_test",
    leases: 0,
    trigger: "background",
  },
  "seed.settle-ended": {
    platform: "ios",
    model: "iPhone",
    osVersion: "18.0",
    sourceId: "src_test",
    outcome: "settled",
    durationMs: 0,
  },
  "baseline.removed": { name: "test", version: 1, reason: "operator" },
  "baseline.stale": { name: "test", version: 1, reason: "test" },
  "config.changed": { keys: [], applied: "live", requesterId: "test" },
  "daemon.started": { version: "test", configSnapshot: {} },
  "daemon.stopping": { reason: "test" },
  "daemon.update-failed": { stage: "installing", from: "1.0.0", to: "1.0.1", message: "test" },
  "daemon.update-skipped": { to: "1.0.1", reason: "busy", message: "test" },
  "daemon.update-started": { from: "1.0.0", to: "1.0.1", forced: false, automatic: false },
  "disk.pressure-detected": { freeBytes: 0, threshold: 1 },
  "memory.pressure-changed": { from: "none", to: "warming-paused" },
  "device.foreign-provenance-detected": { deviceId: "dev_test", platform: "ios", detail: "test" },
  "device.foreign-state-detected": {
    deviceId: "dev_test",
    platform: "ios",
    expected: "ready",
    observed: "shutdown",
  },
  "device.stalled-transition-detected": {
    deviceId: "dev_test",
    platform: "ios",
    state: "provisioning",
    ageMs: 0,
    thresholdMs: 0,
  },
  "cleanup.executed": { ruleName: "test", action: "destroy", target: "dev_test", reason: "test" },
  "doctor.reconciled": { driftFindings: [] },
  "warm-pool.target-missed": {
    platform: "ios",
    model: "iPhone",
    mode: "full",
    origin: "configured",
    count: 1,
    ready: 0,
    reason: "test",
  },
  "worker.connected": { workerId: "wrk_test" },
  "worker.rejected": { reason: "unauthenticated" },
  "worker.disconnected": { workerId: "wrk_test", leaseCount: 0 },
  "worker.removed": { workerId: "wrk_test", reason: "operator" },
  "worker.drain-started": { workerId: "wrk_test" },
  "worker.drain-ended": { workerId: "wrk_test" },
  "request.dispatched": {
    requestId: "req_test",
    workerId: "wrk_test",
    requesterId: "test",
    platform: "ios",
    reason: "free-capacity",
    stage: "test",
    queuedMs: 0,
  },
  "driver.root-rejected": { platform: "ios", root: "/test", reason: "test" },
  "driver.sandbox-rejected": { platform: "ios", reason: "test", detail: "test" },
  "driver.adb-server-rejected": { port: 5037, reason: "test" },
  "driver.backend-rejected": {
    platform: "android",
    backend: "avd",
    reason: "sdk-incomplete",
    message: "test",
  },
  "driver.backend-started": { platform: "android", backend: "avd" },
};

/** why: a test names only the fields it depends on; every other required field takes its default. */
export function eventPayload<Event extends EventName>(
  event: Event,
  fields: Partial<EventMap[Event]> = {},
): EventMap[Event] {
  return { ...DEFAULT_PAYLOADS[event], ...fields };
}

/** why: the `{ event, payload }` pair a registry transition and a driver's outcome carry. */
export function businessEvent<Event extends EventName>(
  event: Event,
  fields: Partial<EventMap[Event]> = {},
): { readonly event: Event; readonly payload: EventMap[Event] } {
  return { event, payload: eventPayload(event, fields) };
}

/** why: the stamped envelope `republish` takes, as a relay hands on a fact made elsewhere. */
export function eventEnvelope<Event extends EventName>(
  event: Event,
  fields: Partial<EventMap[Event]> = {},
  stamp: Partial<Pick<StampedEnvelope, "id" | "timestamp" | "module">> = {},
): StampedEnvelope<Event> {
  return {
    id: "evt_test",
    timestamp: 0,
    module: "test",
    ...stamp,
    event,
    payload: eventPayload(event, fields),
  };
}
