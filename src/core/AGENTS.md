# Core

Does: device management on a worker — registry, state machine, device verbs, reclaim, quarantine, warm pool, seed settle, capacity, cleanup, components, baselines, doctor.
Flows: [startup](../../docs/internal/flows/startup.md), [device selection](../../docs/internal/flows/device-selection.md), [leasing](../leasing/AGENTS.md) (lease flow, when reclaim runs), [warm pool](warm-pool/AGENTS.md), [capacity](capacity/AGENTS.md), [seed settle](seed-settle/AGENTS.md).

## Rules

Wiring:

- `core.connect(ports)` runs once, before any request; a port used before it throws. `physicalDeviceReady` is optional and a no-op before `connect`.
- Core never imports daemon or gateway, and only `usage/` imports history. Leasing and drivers are kept out by the dependency rules `core-not-leasing` and `core-not-drivers`. The `Driver` contract, the device records and the driver errors are `driver-api`, below core.
- The role comes from the daemon, never from a config key; a `mode` key is refused.
- A part takes the config sections it reads, never the whole `Config`: `CoreConfig` (`createCore`), `DoctorConfig`, `CleanupConfig`. A test builds only that slice, or `testConfig` when it needs a whole config; it never writes a whole `Config` by hand.

Lock, claims and commits:

- One `SerializedDecision`, shared by core, leasing and the installer. No driver I/O inside it.
- One claim per device, in memory only.
- Every verb: claim and revalidate (lock) → driver (no lock) → revalidate and commit (lock) → release.
- Only `Registry` writes the `registry` tables, inside `SerializedDecision.run`. A commit is one `state.db` transaction, then memory, then `onCommit`, then the event. A throw rolls back and leaves memory as it was.
- A transition without the one event its edge calls for throws `RegistryEventError`.
- A lease with a requester-chosen id that leaves the registry writes its `ended_lease_ids` row in the same commit, and each commit prunes rows older than `lease.endedIdRetentionMs`.
- A virtual device record is created only by `DeviceProvisioner`. Every driver verb on a registered device goes through `ManagedDeviceLifecycle`.
- A driver keeps its own `DeviceDataTable` (`driver-api/driver.ts`) for a virtual device's `driverData`; a physical device has none.
- A granted request's `grant.device` is read as the device is now.

Devices:

- The state machine is `transition` (`domain/`). `markDeviceMissing` writes `deleted` from any state of a device with no lease. A `deleted` record stays in `state.db` and `status.get` for `devices.deletedRetentionMs`, counted from `deletedAt`, then `snapshot` stops listing it and the next commit drops it, with no event; a row already `deleted` at the first start after the upgrade gets that start's time.
- Destroy only what the registry holds. Two exceptions, both opt-in: `doctor --purge-orphans`, and `nuke --delete-devices` over the set of a driver that refused to start (`refusedDrivers`, #2118), which deletes the simulators and seeds that set holds, after `revalidateRoot` before each destroy.
- Nothing in core acts on a leased device, except `recoverLeased`, under the lease: it reboots with no commit and no event.
- Grant paths select by exact state. `mayBeGranted` refuses every virtual device that has ended a lease, whatever its `leaseIdentity` (ADR 0061 §2).
- A physical device is never destroyed and never counted against capacity.
- `bootForLease` and `readyProvisionedForLease` keep the `boot` claim for the grant; `bootWarm` drops it at `ready`.
- `rebootForLease` shuts a `ready` device down and prepares it again with a lease's `except` list and `needs` under that claim. The record stays `ready` (one `recordRebootedDevice` write, no event); on a failure it commits `ready → shutdown` first. With `restart` false it shuts nothing down and calls `makeReady` with purpose `confirm`.
- `nameForLease` names a `ready` device after a lease's label under that claim, with no boot, and keeps the claim for the handoff. It reports a failed rename and leaves the record as it is.
- `devices.except_categories` holds the list a lease kept running, written in the grant commit (`createLease`). `devices.needs` and `lease_requests.needs` hold `needs` likewise, on a virtual device.
- `shutdown`, `destroy` and `dispose` answer `undefined` for a leased, gone or moved device. That is not an error.
- Unreadable is not gone: startup skips a platform it could not list, and a device of a backend its listing names in `unreadableBackends`; doctor, the lease reconciler and the health monitor leave both alone. `core.resumeBackend(platform, backend)` runs startup's four steps for that backend's devices when it is back.
- Warm pool and startup never install. Instance id is never regenerated.
- `sweepWriteLeftovers` logs a pid-less legacy leftover and never deletes it.
- Doctor's `service-broken` comes from an injected `serviceCheck`, never from drift.

Reclaim and quarantine:

- Reclaim runs after leasing's lease-end commit. A virtual device: shutdown → destroy → `deleted`. A physical device: commit what `driver.reclaim` returns.
- A failed reclaim quarantines, except `BackendNotRunningError`: that leaves the device as it is, to be finished by `resumeBackend`. A physical device that is not present goes `absent` instead, and its reclaim runs again when it is back.
- Quarantine retries run under the `reclaim` claim: a virtual device is destroyed, a physical one reclaimed. A physical device not present, or a virtual device whose destroy meets `BackendNotRunningError`, waits `health.probeIntervalMs`, and that try is not counted.
- Out of retries, a virtual device is destroyed and a physical one unenrolled (`device.quarantine-abandoned`). A destroy that fails leaves the device quarantined, with its capacity slot and no further retry (`device.quarantine-stranded`).
- `quarantineCause` is written at entry; retries keep it and every exit drops it.

Components:

- `ComponentInstaller` is the only caller of `installComponent` and `removeComponent`. One queue per platform, first come; a call for the same component joins. One `DiskSpaceGuard` serves both platforms.
- A removal marks the component under the lock, so `claimProvision` throws `ComponentBeingRemovedError` until it ends.

Baselines (ADR 0061 §4):

- One save or remove at a time. A save: leasing's `releaseToSave` ends the lease, then `ReclaimCoordinator.retireSaved` calls `driver.saveSource` under the `reclaim` claim. A driver failure quarantines the device and answers `BASELINE_SAVE_FAILED`.
- A replace keeps the leased devices of older versions. An older version is dropped only when no device record and no provision (`hold`) has it; that is checked after a save, on every `device.deleted` and at startup.
- `remove` refuses a baseline a lease uses, and destroys each source before its row. `removeAll` (nuke) deletes rows first, only the platform's when nuke names one.
- `checkStale` runs before `list` and `doctor`, after `component.removed`, after a save, and at startup. A failure is logged and goes on, except before `list`, which fails with it.

## Known gaps

- **A rollback keeps a stale quarantine cause.** An older daemon keeps `quarantineCause` unknown; re-entry under it shows the old one.
- **One download at a time per platform.** A second missing runtime waits, spending its own `downloads.timeoutMs`. A bounded model with no `--os` asks Xcode for a bare major; pass `--os`.
- **`component remove` sees only this instance.** One worker per user, so this matters for test roots and a second OS user. Another instance's devices, never-used default-set simulators and foreign devices made after the driver's count are not counted.
- **An older Simlock cannot end a physical lease.** It skips `physicalDevices`; `beginRelease` throws `UnknownDeviceError`. Release physical leases before a rollback.
- **Two instances can enrol one device.** Only test roots and a second OS user can run a second instance. Each release uninstalls apps not on its own list. Enrol a device in one instance only.
