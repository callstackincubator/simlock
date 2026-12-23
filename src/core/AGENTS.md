# Core

Does: device management on a worker — registry, state machine, device verbs, reclaim, quarantine, warm pool, seed settle, capacity, cleanup, components, baselines, doctor.
Flows: [startup](../../docs/internal/flows/startup.md), [device selection](../../docs/internal/flows/device-selection.md), [leasing](../leasing/AGENTS.md), [warm pool](warm-pool/AGENTS.md), [capacity](capacity/AGENTS.md), [seed settle](seed-settle/AGENTS.md).

## Rules

Wiring:

- `core.connect(ports)` runs once, before any request; a port used before it throws. `physicalDeviceReady` is optional and a no-op before `connect`.
- Core never imports daemon, gateway, leasing or drivers (ARCHITECTURE dependency rules); only `usage/` imports history. The `Driver` contract, device records and driver errors are `driver-api`, below core.
- The role comes from the daemon, never a config key; a `mode` key is refused.
- A renamed or removed setting is one `ConfigMigration` on a list (ADR 0132); the loader names none.
- A part takes the config sections it reads, never the whole `Config`: `CoreConfig` (`createCore`), `DoctorConfig`, `CleanupConfig`. A test builds that slice, or `testConfig` for a whole one, never a hand-written `Config`.

Lock, claims and commits:

- One `SerializedDecision`, shared by core, leasing and the installer. No driver I/O inside it.
- Every verb: claim and revalidate (lock) → driver (no lock) → revalidate and commit (lock) → release. One claim per device, in memory only.
- Only `Registry` writes the `registry` tables, inside `SerializedDecision.run`. A commit is one `state.db` transaction, then memory, `onCommit`, the event. A throw rolls back and leaves memory as it was.
- A transition without the one event its edge calls for throws `RegistryEventError`.
- A lease with a requester-chosen id that leaves the registry writes its `ended_lease_ids` row in the same commit; each commit prunes rows older than `lease.endedIdRetentionMs`.
- Only `DeviceProvisioner` creates a virtual device record; every driver verb on a registered device goes through `ManagedDeviceLifecycle`.
- A driver keeps its own `DeviceDataTable` (`driver-api/driver.ts`) for a virtual device's `driverData`; a physical device has none.
- A granted request's `grant.device` is read as the device is now.

Devices:

- The state machine is `transition` (`domain/`). `markDeviceMissing` writes `deleted` from any state of a device with no lease. A `deleted` record stays in `state.db` and `status.get` for `devices.deletedRetentionMs` from `deletedAt`; then `snapshot` stops listing it and the next commit drops it, with no event. A row already `deleted` at the first start after the upgrade gets that start's time.
- Destroy only what the registry holds. Two opt-in exceptions: `doctor --purge-orphans`, and `nuke --delete-devices` over a refused driver's set (`refusedDrivers`, #2118, ADR 0128), which deletes its seeds (sources root proven) and simulators, each after `revalidateRoot` (default set: its mark).
- Nothing in core acts on a leased device except `recoverLeased`, which reboots under the lease with no commit and no event.
- Grant paths select by exact state. `mayBeGranted` refuses every virtual device that has ended a lease, whatever its `leaseIdentity` (ADR 0061 §2).
- A physical device is never destroyed or counted against capacity.
- `bootForLease` and `readyProvisionedForLease` keep the `boot` claim for the grant; `bootWarm` drops it at `ready`.
- `rebootForLease` shuts a `ready` device down and prepares it again with a lease's `except` list and `needs`, under that claim. The record stays `ready` (one `recordRebootedDevice` write, no event); on failure it commits `ready → shutdown` first. With `restart` false it shuts nothing down and calls `makeReady` with purpose `confirm`.
- `nameForLease` names a `ready` device after a lease's label under that claim, with no boot, and keeps the claim for the handoff. A failed rename is reported; the record stays.
- `devices.except_categories` holds the list a lease kept running, written in the grant commit (`createLease`); `devices.needs` and `lease_requests.needs` hold `needs` likewise, on a virtual device.
- `shutdown`, `destroy` and `dispose` answer `undefined`, not an error, for a leased, gone or moved device.
- Unreadable is not gone: startup, doctor, the reconciler and the health monitor skip a platform they could not list and a backend its listing names unreadable.
- Warm pool and startup never install. Instance id is never regenerated. `sweepWriteLeftovers` logs a pid-less legacy leftover, never deletes it.
- Doctor's `service-broken` comes from an injected `serviceCheck`, never from drift.

Reclaim and quarantine:

- Reclaim runs after leasing's lease-end commit: a virtual device goes shutdown → destroy → `deleted`; a physical device commits what `driver.reclaim` returns.
- A failed reclaim quarantines; `BackendNotRunningError` leaves the device as it is. A physical device not present goes `absent` instead, and its reclaim runs again when it is back.
- Quarantine retries run under the `reclaim` claim: a virtual device is destroyed, a physical one reclaimed. A physical device not present, or a virtual one meeting `BackendNotRunningError`, waits `health.probeIntervalMs`, uncounted.
- Out of retries, a virtual device is destroyed and a physical one unenrolled (`device.quarantine-abandoned`). A destroy that fails (not `BackendNotRunningError`) leaves the device quarantined, keeping its capacity slot, with no retry (`device.quarantine-stranded`).
- `quarantineCause` is written at entry; retries keep it and every exit drops it.

Components:

- `ComponentInstaller` alone calls `installComponent` and `removeComponent`: one queue per platform, first come, a call for the same component joining.
- One `InstallSpace` serves both platforms (ADR 0148 §5, §6). It counts per disk (`Filesystem.diskAt`), never per folder, and the driver is asked for the footprint only at the front of the queue. An install that does not fit is refused, never queued. A finished install's space stays counted while another on that disk runs.
- A removal marks the component under the lock: `claimProvision` throws `ComponentBeingRemovedError` until it ends.

Baselines (ADR 0061 §4):

- One save or remove at a time. A save: leasing's `releaseToSave` ends the lease, then `ReclaimCoordinator.retireSaved` calls `driver.saveSource` under the `reclaim` claim. A driver failure quarantines the device and answers `BASELINE_SAVE_FAILED`.
- A replace keeps the leased devices of older versions. An older version is dropped only when no device record and no provision (`hold`) has it, checked after a save, on every `device.deleted` and at startup.
- `remove` refuses in-use baselines and deletes sources first. Nuke deletes rows first for active drivers and preserves refused drivers' rows on failure.
- `checkStale` runs before `list` and `doctor`, after `component.removed`, after a save, and at startup. A failure is logged and goes on, except before `list`, which fails with it.

## Known gaps

- **A rollback keeps a stale quarantine cause.** An older daemon leaves `quarantineCause` unknown, so re-entry under it shows the old one.
- **One download at a time per platform.** A second missing runtime waits, spending its own `downloads.timeoutMs`. A bounded model with no `--os` asks Xcode for a bare major: pass `--os`.
- **`component remove` sees only this instance.** One worker per user, so this matters for test roots and a second OS user. Not counted: another instance's devices, never-used default-set simulators and foreign devices made after the driver's count.
- **An older Simlock cannot end a physical lease.** It skips `physicalDevices`, so `beginRelease` throws `UnknownDeviceError`. Release physical leases before a rollback.
- **Two instances can enrol one device.** Each release uninstalls apps not on its own list. Enrol a device in one instance only.
