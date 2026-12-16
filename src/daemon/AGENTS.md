# Daemon

Does: one process per data directory — composes a worker or a gateway and serves the contract on a unix socket.
Flows: [startup](../../docs/internal/flows/startup.md), [device.exec](../../docs/internal/flows/device-exec.md), [gateway](../gateway/AGENTS.md).

## Rules

Dispatch:

- One `Dispatcher` instance serves the socket, the uplink and HTTP; HTTP calls `DaemonServer.dispatch` in process.
- Handlers never see raw input and never check roles: `runDispatch` (`src/dispatch/dispatch.ts`) does both first.
- The `authorize` hook lets an unknown lease id pass, so the handler answers `UNKNOWN_LEASE`, not `FORBIDDEN`.
- `worker.drain` and `worker.undrain` answer only the gateway's uplink (ADR 0122); the worker stores nothing.
- On a joined worker with `gateway.localLeases: "deny"` (ADR 0097), `lease.request` from any session but the gateway's uplink is refused with `LOCAL_LEASES_DENIED` in the handler, from the session and never the role, unless the worker already stores that request under its idempotency key.
- Lists filter in the handler, not in `authorize`: an `agent`'s `lease.list`, and `status.get`'s `leases` and `waiting`, hold only what its principal owns.

Start and stop:

- The socket claim comes before any write to `admin.token` and before converge. A daemon that lost the claim never touches `admin.token`.
- `admin.token` is removed on stop before the endpoint is released, so an old shutdown cannot remove a replacement's credential.
- A worker with real drivers takes the worker lock (`ports/host/worker-lock.ts`) before `discoverDrivers`, makes sure it holds it after the socket claim, and releases it after the drivers are disposed and on a failed start; substituted drivers and gateways never take it.
- On a worker, no request but `hello`, `status.get`, `daemon.stop` and `daemon.update` with `query` runs before converge ends. A gateway's dispatcher never parks.
- `daemon.stop` is handled by the server, before the version and stopping gates. `daemon.update` skips only the version gate.
- `daemon.started` is emitted only after converge, and never after `daemon.stopping`. A stop during converge arms nothing.
- `DaemonAlreadyRunningError` skips `settle` and `dispose`: the live daemon may share the drivers' adb server. The entry then exits at once (`process.exit`), since a start that lost the claim keeps its drivers' children.
- A bind failure of the HTTP listener fails the start and stops the daemon (`http-start-failed`).
- `daemon.stop` releases nothing; leases persist with their deadlines.
- `dispose` stops the event history after the drivers are disposed, and closes `state.db` last.
- A history file that fails costs only history. A start the history refuses (a newer stored projection version, a failed migration) stops the daemon (`history-refused`).
- The Windows supervisor (`service-main.ts`, ADR 0086) imports only `ports/` and `shared/`.
- A daemon works in its own role's data directory. Its one look outside is the update's `socketHeld` probe of the other role's socket (`composition-support.ts`).

Connections:

- Role and principal are fixed at `hello` for the connection's life. The uplink connection is `admin` by acceptance; a session (`acceptSession`, ADR 0081) has its token's role, principal, name and `via` from the upgrade, so its `hello` names no principal that counts and a credential is refused; otherwise admin comes only from a credential at `hello`, never from the socket itself.
- `token.revoke` closes the token's open sessions (`closeSessionsForToken`, 4003) on a worker and a gateway; a session's principal is its token id. The leases go on.
- No protocol overlap leaves the connection open: every request but `daemon.stop` and `daemon.update` gets `PROTOCOL_VERSION_UNSUPPORTED`.
- A closed connection silences its pushes and ends a passthrough's hold (below); the request, the lease and a running command go on.
- A `driver.passthrough` with a `requesterId` holds every lease of that requester id in use until its connection closes (`DispatchSession.connectionClosed`, ADR 0094 §2); a closed connection releases the hold and nothing else.
- `lease-lost` skips the connection that asked for that release.

Settings (ADR 0099):

- `settings.set` is the one writer of `config.json` while the daemon runs, one change at a time. It refuses a program key from every session whose `via` is not `socket`.
- The running config's `idle` and `diskPressure` are live holders (`createLiveSettings`): a reader keeps the object or a function, never a copy of a number.

Update:

- A gateway's update holds no leases, so it never waits.
- `query` starts nothing. A call during an update follows it; `force` on `waiting` installs now.
- A lone worker with `update.auto` on runs `startAutoUpdate` (`auto-update.ts`): a tick every 5 minutes and at each lease end, inside `update.window`, checks the install and the pick, takes `holdForUpdateIfIdle`, and starts the coordinator's automatic path. A joined worker and a gateway never run it. Any throw between the hold and the launch releases the hold and drops S1 `pending`.
- `auto-update.json` (S1, `auto-update-state.ts`) is written before the launch and read beside `readResultFile`: `pending.to` running is `lastUpdate`, `pending.from` running is `failed`, and an updater's failure while the daemon runs writes `failed` at once. A pick equal to `failed.to` is skipped `failed-before`. A damaged file is absent, with one warning.
- `daemon.restart` (ADR 0099 §6) is no update: it sets no `update`, emits no event and holds no leases, and a `daemon.update` that would start one while it runs answers `DAEMON_STOPPING`.
- `DaemonServer.start` calls `readResultFile()` after convergence and before health is `running`, so a `running` daemon already shows the failure. `announceResultFile()` emits `daemon.update-failed` once the daemon serves, so a parked `events.subscribe` receives it.

Relays (worker side):

- `relay.request` runs only on the uplink connection.
- A `twoWay` relay runs no body cut-off. Its target answers a refusal before touching the pipe, or a 2xx with no body and then uses the pipe; the call answers once both directions have ended. The silence bound is the gateway's.
- `files` is the one relay target the core names: the lease files of a worker, served for a gateway (ADR 0067 §7). A module cannot take the name.
- `GatewayUplink` retries forever.

## Security model

Cooperative identity, not a hostile-process boundary.

- Every socket peer is the same OS user; file modes are the real boundary. An existing data directory is never chmod'ed; the daemon warns when group or others can reach it. On Windows no directory guards the pipe: see [ports](../ports/AGENTS.md).
- A `hello.principal` is a claim. Ownership checks stop accidents, not attacks.
- A worker that joins a fleet grants its gateway `admin` over itself, and must not be able to crash, stall or corrupt it: see [gateway](../gateway/AGENTS.md#rules).
- An `agent` token is shell access to the worker: `device.exec` runs host tools as the daemon's user, with only the keys `execBaseEnvironment` (`exec-env.ts`) keeps plus the command's own. A sandboxed iOS worker (ADR 0103) boxes in the simulator an app runs in, not the token: it stays shell access through other tools.
