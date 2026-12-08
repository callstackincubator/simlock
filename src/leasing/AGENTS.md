# Leasing

Does: every lease rule on a worker — admit, queue, plan, grant, renew, end, recover.
Flows: [device selection](../../docs/internal/flows/device-selection.md), [startup](../../docs/internal/flows/startup.md).

## Rules

Order of a lease: admit → resolve → plan → perform → plan again → grant → renew → end → lease-end participants → reclaim.

The lock:

- One `SerializedDecision` per core, shared with core's reclaim, warm pool and registry writers. Read-decide-commit runs under it; driver I/O never does.
- Admit, plan and grant run under the lock. Resolve and perform (provision, boot, evict) run outside it, and a new plan follows every perform.
- A grant is one registry commit: device `leased`, lease and request together.
- Events go out after the commit that made them true.
- A physical device's presence is read outside the lock and checked again inside it before the grant.

The queue:

- `LeaseRequestBook.admit` stores the request before it queues it.
- Admit refuses a chosen lease id a live lease or a waiting request holds (`LEASE_ID_TAKEN`), then one whose lease ended within `lease.endedIdRetentionMs` (`LEASE_ENDED`, kept in the registry; ADR 0074 §4).
- With `warmPool.enabled: false`, every queued virtual request plans, oldest first in the order they were admitted, each against the capacity the earlier ones left; a new request plans at once and joins the back only when refused. With the pool on, only the head of the virtual line plans (ADR 0038 §6), so the pool never sees a second device made for one request. A `noWait` request is refused `behind-earlier-request` while any virtual request waits, pool on or off. Every physical waiter plans.
- A request's queue timeout is fixed at its first enqueue.
- A waiting reason is never stored: not in `state.db`, not in an event. The waiter keeps it in memory from its latest enqueue; `waitingRequests()` lists it on a `queued` entry, never on a `starting` one.
- A first provisioning failure plans again at once; a second rejects the waiter with `ProvisionFailedError`, a probe included, and wakes the queue.
- A boot failure destroys the device. A destroy that fails hands it to core's quarantine through a port leasing declares, and the waiter's slot is freed either way.
- Cancelling a queued waiter wakes the queue; a physical one mid presence read wakes it after its claim is released.
- A grant of a ready device wakes the queue, so the next waiter plans without another event.
- A device made from an older baseline version is never granted: a copy that finishes after a save is deleted at the grant check, and its waiter plans again.
- A request naming a baseline attempts no download.
- A request with `except` (ADR 0066) boots with the list. A ready warm device is shut down and prepared again under its `boot` claim, with no capacity reservation (plan `reboot-ready`, `ManagedDeviceLifecycle.rebootForLease`), except that at `new-devices-paused` the request waits `memory-pressure` instead; the grant is `booted`.
- A request with `needs` (ADR 0105) on a slim spec passes them to `makeReady`; a met need is granted as it is, and a ready device is rebooted only when `driver.slimTurnsOff(needs)` is true. A boot that failed after services may have been kept counts toward the one retry (`bootKeepsServices`). Idempotency compares `needs` as a set; fleet routing ignores them.
- A labelled request on a driver with `nameForLease` (iOS) has a ready virtual device named under its `boot` claim before the grant (plan `name-ready`), with no boot and no reservation; the grant stays `warm`. A failed rename is logged and the lease granted; a device no longer `ready` is released and the request plans again. `except` reboots instead, which names it.
- A driver with `confirmReadyBeforeGrant` (Android, #2112) has each ready virtual device confirmed under a `boot` claim before its grant: plan `confirm-ready`, `rebootForLease` with no shutdown, `makeReady` purpose `confirm`. The grant stays `warm`. A device that does not answer fails as a boot does (destroyed, or quarantined), and the request plans again with no provision-failure count: only a failed reboot counts toward `PROVISION_FAILED`, and a confirmation that fails and leaves its device unretired (still `ready`) counts too, so the plans end.
- A slim baseline's `except` names go to `driver.resolveSpec` too, so an unknown name is `BAD_REQUEST`; a full baseline refuses `except`.

Ending a lease:

- Every ending goes through `LeaseReleaseCoordinator`: one commit puts the device in `reclaiming`.
- A closed connection ends no lease.
- With `lease.idleAfterMs` set, a lease with no use for that long ends `idle`, renewed or not (ADR 0094).
- Lease-end participants run after that commit, outside the lock, with an `AbortSignal` bounded by `lease.endWaitMs`. Reclaim waits for them.
- Reclaim deletes a virtual device whatever `lease.identity` says (ADR 0061 §2), and quarantines on failure.
- A leased physical device read not present for `health.stableObservations` reads ends its lease as `device-lost`, with no reclaim.
- No background job acts on a leased device. The one exception is the health monitor, and it acts under the lease.
- `releaseToSave` ends the lease `explicit`, then runs `save` in the reclaim's place under the `reclaim` claim, so nuke's maintenance waits for it.

Holds, stop and start:

- `holdForUpdate()` is apart from `beginMaintenance`, so the warm pool and reclaim go on: nuke stops them, an update does not. It refuses every request not provisioning right now; one already provisioning is granted. Renew and release never go through admission.
- `stopCreations()` runs in the daemon's stop before the warm pool drains and nothing clears it: from then on a plan to create a device or evict one is given back (its reservation or claim released) and starts nothing, while a plan that grants a ready device or boots a shut-down one runs as before. A creation already under way ends in a grant.
- `settleAcquisitions()` stops planning for good and waits for every request already provisioning or booting. The daemon calls it in `dispose` before any driver is disposed, so a stop never disposes a driver under a running boot (#1200).
- A daemon start fails every request the previous process left open, as `daemon-restarted`.
- The gateway forwards renews; it runs no timers of its own.

Boundaries:

- Every lease rule lives here. Core reaches leasing only through the ports `createLeasing` builds.
- `createLeasing` takes `LeasingConfig` (`lease`, `health`, `warmPool.enabled`), never the whole config.

## Known gaps

- **A crash mid-reboot of a warm device for an `except` lease** leaves the request failed at startup (`daemon-restarted`) and a `ready` record whose simulator may be shut down; startup's reconcile only reports that drift. A later grant of it is caught by the health monitor, which reboots it under the lease.
- **A warm simulator stays labelled** when its grant fails after the `name-ready` rename; the next lease renames it again.
- **A SIGKILLed holder keeps its device until the TTL.** It runs no release.
  Bound it with `lease.defaultTtlMs` or `--ttl`; `simlock release <id>` ends it now.
- **Recovery restores the disk, not the session.** Apps, log streams and
  port forwards inside the device die with it; the holder gets
  `device-unhealthy` and must rebuild them. Detection takes up to
  `health.probeIntervalMs` × `health.stableObservations`.
- **Lost queue wakes and stop races, from the lease model.** Rerun each with `SIMLOCK_MODEL_STRICT=<n> SIMLOCK_MODEL_SEED=<seed> pnpm exec vitest run --project unit src/leasing/lease-model.test.ts`:
  1 (seed 1): a request whose lease write failed waits beside its ready device, past its deadline too, until another event wakes the queue.
  2 (seed 1): a start fails when the driver's shutdown fails on a device a killed worker left reclaiming.
  3 (seed 3): a release begun just before a stop reclaims its device after the stop.
  4 (seed 1): device work that ends without a grant (a failed provision or eviction, a no-wait refusal) can leave the next waiter unwoken.
- **Abort does not stop device work.** `lease.cancel` during provisioning
  answers `not-cancellable`. The client waits, releases a late grant, and
  reports `CANCELLED`. Use a tight `timeoutMs` instead.
