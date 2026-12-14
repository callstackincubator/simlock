# Agent-device edge

Does: runs two agent-device daemons per worker (simulators over Simlock's set, phones beside it with no set) and serves the agent-device CLI at `/v1/agent-device/*`, one simlock lease per agent-device lease.

## Rules

Boundaries:

- The simlock lease is the only clock; an agent-device lease never outlives it.
- The edge imports nothing from the gateway or drivers and names no gateway type: `gateway.ts` builds the `FleetPort`. No dependency rule holds this. One exception: `RunnerPrebuild` runs `xcrun simctl` itself, on its private set (ADR 0116), bar one read-only `list`.
- The front map, renewals, release scopes and idle-ended set are memory only.

On and off:

- On only by default and the command not found: the capability reads `off` and `agentDeviceFindings` says nothing (`isAbsentByDefault`). Every other trouble, and a not-found with `enabled: true`, stays `unavailable` with its finding.
- The capability follows the simulator daemon; doctor lists a finding per daemon.
- Only `start-failed` retries; other `unavailable` reasons need a restart.

The two daemons:

- The phone daemon starts after the simulator daemon's start settles.
- A pid from an earlier run's record is signalled only after its role's whole marker (`--simlock-home`, and `--simlock-role=phones` for the phone daemon) matches the end of its command line, and again before SIGKILL.
- A daemon that survives its stop keeps its pid record for the next start.
- The supervisor never downloads agent-device.
- On a macOS worker with iOS on, `RunnerPrebuild` builds agent-device's iOS runner once the simulator daemon's start settles, unawaited: a throwaway simulator in the private set in the build folder under the data folder (a marked root, ADR 0116 §4), `doctor` polled until cached, then deleted. A failure logs a warning; stop waits only briefly.
- A daemon's environment takes no `AGENT_DEVICE_*` key from the operator's shell. The simulator daemon's takes its runner idle stop (`iosRunnerIdleStopMs`) from config. The phone daemon's takes no simulator set or driver lease key, and names the host's default adb server.
- A platform that is off is hidden from both daemons by a sentinel.
- `AGENT_DEVICE_POLICY` keeps agent-device from booting or shutting down a device.
- `RoutedHostLink` sends a physical allocate, and later calls for that lease, to the phone daemon, and all else to the simulator daemon. It forgets a lease when it ends.
- Each daemon has its own `ReleaseScopeRecord` and `AgentDeviceLeaseEnd`; only the one whose record holds an ended lease's scope sends a release.

Front:

- The front serves only the `agent` role.
- `checkRequest` runs first: no platform but iOS and Android, no device selector but the leased one, no device set or allowlist, `install` only from an upload, `devices` alone, forwarded without `requestProgress`.
- A `devices` answer is cut to the token's leases.
- A `GET /health` reply loses `lease-admission` from `capabilities` and `upstream.capabilities`: a client that sees it sends no heartbeat before a command, and the heartbeat's reply is where a lease is restored or ended (ADR 0071).
- An `open` reply loses its four worker-path keys.
- The host overwrites the client's tenant. A call that names a lease gets a tenant made from the principal and the lease id, so each lease's sessions, uploads and artifacts are its own; a call naming none keeps the principal's. A relayed call keeps the gateway's tenant. On a worker, a non-RPC call naming a lease the token does not hold is refused 403.
- A heartbeat is forwarded with `ttlMs` raised to `agentDeviceLeaseMaxTtlMs`, then renews the simlock lease (`lease.renew` only when it moves the deadline). On `LEASE_NOT_FOUND` for a lease simlock still holds, the front allocates it again on the same device, one at a time; a failed re-allocate is retryable and keeps the lease. `LEASE_EXPIRED`, `LEASE_REVOKED`, a lease agent-device ended itself, and one simlock no longer holds release the simlock lease: "ended by simlock".
- On a gateway, a lease `lease.list` omits ends only when the index lost it (`HostLink.stillHeld`); a worker's list is final.
- A release goes to agent-device first, then `lease.release`.
- After a standalone worker restarts, the token's front-made leases are rebuilt into its map (`adoptable`).
- A command on a lease runs through `Renewals`, renewing the simlock lease until it ends, within `lease.maxTtlMs`; standalone `boot` checks liveness without renewing.
- A reply naming `endedLeases` ends each simlock lease this token holds, as a release does: agent-device sends no release for a lease it ended.
- A `close` (or batch with one) whose reply names a closed session and no `endedLeases` ends the simlock lease only for an entry allocated again after agent-device forgot it, without `retainOnClose`. An `adopted` entry's close is agent-device's.
- Standalone `boot` on a leased device is answered by the front; in a batch, agent-device's policy refuses it.
- `orientation` on an iOS phone or tablet simulator lease (foldables excepted) is `device.rotate`, answered unconfirmed; else it forwards.

A handover identity (ADR 0098 §4): `open` leases nothing; every call is held to the handed-over lease, which the host's attach owns in agent-device under an id and tenant it makes. `close` ends the simlock lease; the CLI's `release` only agent-device's.

Lease end and stop:

- `AgentDeviceLeaseEnd.leaseEnded` waits for a running allocate or release, releases with the recorded scope under leasing's signal, closes the lease's sessions unless that answers `released: true`, then deletes their folders in its daemon's `sessions`; agent-device deletes none.
- Each daemon start empties its `sessions` folder first: it holds the previous daemon's.

Local profile ([ADR 0046](../../docs/internal/adr/0046-a-standalone-worker-serves-agent-device-by-default-with-a-private-profile.md)):

- `definition.ts` declares the profile file as plain data; no worker code runs for it. The host writes it at each start, reuses the one `agent` token with its label, and revokes others with it.
- With HTTP or the module off, the host deletes the file and revokes the token.

## Flow: agent on a worker

1. The CLI's `open` sends `agent_device.lease.allocate` with its own lease id.
2. The front refuses what it cannot map, then asks leasing (`lease.request`) with that id as lease and requester id.
3. If the CLI hangs up while the request waits, the front cancels it.
4. On the grant it forwards the allocate with the granted device's address in place of the CLI's selectors.
5. agent-device refuses: the front releases the simlock lease. It accepts: the front keeps a map entry.
6. Release (see Front): the lease end then finds no scope.

## Flow: through a gateway

1. The gateway's front runs the same rules; its link is `RelayHostLink`.
2. The allocate's `lease.request` requires the `agent-device` capability, so it lands on a worker that has it.
3. Calls forwarded to the lease's worker carry a tenant made from the gateway's instance id, the principal and the lease id (`relayTenant`); standalone `boot` is answered by the gateway front instead. A lease that is not the token's is refused 403. Without a lease only `GET /health` is relayed.
4. Relayed calls drop the client's `x-agent-device-instance` and `x-agent-device-upstream-instance` pins, which name the `/health` daemon.
5. On the worker, `agentDeviceRelayTarget` hands the call to `RoutedHostLink` and the host, the tenant as requester. No front rules run there.
6. Worker unreachable: the call answers "try again", and a command so answered ends its renewal reference.
7. A lease the index dropped is routed for `lease.maxTtlMs`; an unknown one is unreachable for `START_WINDOW_MS` after a gateway start.
8. After a gateway restart the front's map is empty: the token's `adoptable` leases are rebuilt before any rule reads it.

## Known gaps

- **A call on a phone lease drops the client's instance pins too.**
- **Only `open` and a batch with one are cut of worker paths** (#2190): others keep theirs.
- **Calls that name no lease share the token's tenant**: `session list` and an upload with no lease header see every run's leftovers.
