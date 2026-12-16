# Gateway

Does: a daemon started with `--gateway` (it lives in `<root>/gateway`): owns no devices, fronts the workers that dial in.
Flows: [device selection](../../docs/internal/flows/device-selection.md), [device.exec](../../docs/internal/flows/device-exec.md), [worker update](../../docs/internal/flows/worker-update.md), [leasing](../leasing/AGENTS.md).

This manual also covers the worker's end of the uplink.

## Rules

Trust in a worker:

- A worker must not crash, stall or corrupt its gateway: a bad reply fails that call, every view read is bounded, a link whose refreshes keep timing out is closed.
- Only `WorkerLink` republishes onto the bus, live or caught up, adding `workerId` and keeping the worker's event id, name and timestamp.
- On connect, `events.replay` is paged back to the cursor and republished oldest first; live pushes wait; a snapshot read meanwhile only adds lease index entries, never removes one. No cursor, none.
- A worker event named like one only a gateway authors (`GATEWAY_OWN_EVENTS` in `worker-link.ts`), nested past `MAX_RELAYED_PAYLOAD_DEPTH` or not serializable is dropped; any other name is forwarded, known here or not.
- Only a `worker` token pinned to the claimed worker id opens an uplink; a new one under a live worker id replaces the old, and `token.revoke` closes the token's.
- A protocol mismatch leaves the link open: the view is `incompatible` and that worker is asked only `daemon.update` with `query`.
- A gateway refuses `fleetRequestId` and `owner` on `lease.request` from everyone; only its own dispatch sets them.
- A worker is told its drain at every connect and change (`WorkerLink.tellDrained`, ADR 0122); the commands wait for it, bounded, and never fail for it.

Leases:

- Only the worker's relayed fact or answer ends a lease; the gateway never decides it is gone and runs no TTL timer.
- Every `lease.request` carries `allowDownload: false` (ADR 0115); none waits in a worker queue, as every dispatch is `noWait: true`.
- Only the gateway's prefix `gw:<instance id>:` marks its leases; the lease index (so `release-all`) and retention read it.
- In the first minute after a start, a generated lease id missing from the index answers `WORKER_UNREACHABLE` until its worker reports.
- The lease index is rebuilt from the views' leases. An entry goes only when consecutive snapshots lack it; it survives a disconnect and goes with the view.
- A lease the worker answered released or `UNKNOWN_LEASE` is not added back by a later snapshot that lists it; `UNKNOWN_LEASE` also drops the entry.
- A refusal is remembered against the worker's `viewLoadKey` until its view changes. `DAEMON_UPDATING` is handled as `NO_CAPACITY`; an old worker's `BAD_REQUEST` waits (`worker-too-old`).
- A worker's failure before its first progress push sends the request to another worker or the queue; after one it ends `worker-failed`.
- A granted lease id unlike the forwarded `leaseId` is released on the worker and the request tries again.
- `lease.maxPerRequester` counts the index plus a pending request, not a lease past its last reported deadline on a disconnected worker.
- `gateway.execTimeoutMs` is a backstop over the worker's `exec.timeoutMs`, not the limit.

Fleet rollout (`fleet-rollout.ts`):

- Its state is S1 (`auto-update.json`), written only through `update.autoFile()` so the daemon's own pending write never overwrites it; a halt survives a restart.
- A tick runs no npm: the step comes from the daily check's kept pick. A tick runs every 5 minutes and on each view change, one at a time.
- Each worker call is bounded by its own 90 s timer; one worker's hang never stalls the rest.
- The gateway's own update waits while a worker is behind it or a request waits; from its start `refuseQueuing` makes a request that would queue fail `DAEMON_UPDATING`, and it ends when the update fails or the gateway is ready again.
- A skip is one `daemon.update-skipped` per reason and target, and shows as `autoUpdate.lastSkip` on `status.get`.

State and reads:

- Persisted: the drained ids, tokens, the ended chosen lease ids and cursors in `state.db`, `instance.json` and the event history; the lease index, views and fleet requests are memory only. The registry loads the drained ids before the uplink listener opens.
- A disconnected view is kept for `gateway.disconnectedRetentionMs` and while a lease of this gateway on it is live.
- Reads answer from the views, not a worker call; a `starting` view has no catalog or baselines; `routingViews` puts the last ones back.
- A non-admin sees only what its principal owns: its index entries, its waiting fleet requests and `workers[]` minus each worker's own `leases` and `waiting`.
- An uplink drop keeps the view as `disconnected`; in-flight calls answer `WORKER_UNREACHABLE` and an in-flight lease request ends `worker-failed`.

Relay:

- `relay.*` runs only on a worker's uplink session; a gateway refuses it from everyone.
- A worker never holds a gateway credential: `relayHeaderPairs` (`../contract/relay/relay.ts`) drops the credential headers and the configured `http.proxyAuth.header`.
- Every wait is bounded on the `Clock`: a deadline for the channel and head, then a silence bound on the body. At either limit: `WORKER_UNREACHABLE` and `relay.cancel` to the worker.
- A file upload (`upload` on the call) is bounded by the caller's `UPLOAD_STALLED` silence instead; its head deadline starts at the body's end.
- A two-way relay keeps both directions open after a 2xx head; ending one leaves the other.
- Its silence bound (`TWO_WAY_SILENCE_MS` in `relay.ts`) counts only bytes read from the worker and pauses while the relay's read-ahead is full. A worker module keeps it alive by the heartbeat in `../modules/relay-channel.ts`.
- On an uplink close the worker aborts that connection's relays; leases, requests and exec keep running.

## Flow: a lease through a gateway

1. `GatewayDispatcher` fills and caps `ttlMs` from the gateway's own `lease` config.
2. `FleetLeaseCoordinator` admits under its own `SerializedDecision`: replay, requester limit, taken lease id, ended lease id; then stores the request and emits `lease.requested`. With `gateway.admission.command` set it runs outside the lock; no decision refuses (ADR 0074 §1).
3. It walks the open requests by priority, then oldest first, on admit, each view change and each settled attempt. [Routing](routing/AGENTS.md)'s `assess` ends a request no worker can serve, but a missing runtime the policy allows is first installed on one worker (ADR 0115); `select` picks among workers not claimed this pass or refused at their current view.
4. No pick: a `noWait` request ends `NO_CAPACITY`; any other queues in the gateway (`lease.queued`).
5. A pick: `lease.request` goes to that worker's [leasing](../leasing/AGENTS.md) over its uplink, as requester `gw:<id>:<requester>`, bounded by `gateway.leaseRequestTimeoutMs`. The first progress push emits `request.dispatched`; a refusal before it restarts the walk without that worker.
6. Grant: the gateway lease id is the caller's `leaseId`, else `<workerId>.<workerLeaseId>`. The index entry is added, `request.granted` emitted, and the worker's view re-read before any answer.

## Known gaps

- **A starting worker's leases are hidden from their owner.** `lease.list` and `lease.get` omit them for the startup checks plus one refresh. Remote commands fail with "No lease is held by …", MCP `status()` reports none; the lease stands.
- **A fleet request is stored only once a worker takes it.** A gateway restart loses every open request: ids answer `404`, a repeated `Idempotency-Key` is new (maybe `REQUESTER_ALREADY_LEASED`).
- **A dispatched request whose uplink drops may have granted a lease anyway.** Client sees `WORKER_UNREACHABLE`; the lease stands until TTL; a re-request may name it or get a second lease.
- **A lease survives a gateway restart, but nothing renews it until the gateway is back.** Renew, release and exec fail; past the TTL it expires.
- **Local agents and the gateway share a worker's capacity.** A busy machine answers `NO_CAPACITY`; `worker drain` leaves it to the owner.
- **`device.exec` backpressure through a gateway does not slow the worker's own process.** A slow fleet client is buffered in the gateway.
- **A worker's future-stamped event keeps its own timestamp.** ADR 0014 §2 has the gateway republish the worker's `timestamp`; amending it is the maintainer's call.
- **Gateway warm hits miss some devices.** A slim-pool device that failed its slim pass reports and counts as `full`; a default-slim worker's full device on an unslimmable runtime is no hit for a mode-less request, and a `--mode slim` request there misses a ready full device.
