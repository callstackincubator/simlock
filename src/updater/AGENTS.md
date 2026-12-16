# Updater

Does: the process a daemon starts to install a Simlock version with npm and restart the role's daemon, or, with `--restart`, to restart it with no install; it rolls back a version that does not start. A gateway's updater with `--with-worker` does both for the worker of its install too.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk, so the whole updater must be loaded before it starts. A lazy `import()` on the updater's path would load a replaced file.
- A failed install leaves the daemon untouched: nothing is stopped before the install succeeds.
- "Stopped" is a refused connection, and for the old daemon an exited pid, never a failed handshake: a daemon that accepted `daemon.stop` still holds the socket and the databases while it settles. A socket file with nothing behind it is stopped too.
- `socketHeld` is the one check that a socket still has a daemon behind it. The daemon uses it too, for its shared-install check.
- The databases are copied only after the stop, into an `update-backup` emptied first (a failed rollback leaves the folder behind), and restored only when nothing holds the socket. Under a service manager the service may have restarted a daemon by then: it gets `daemon.stop` first. One that never stops leaves the copy in `update-backup`, and the rollback fails.
- The probe's `state` is `daemon.update` with `query`, a call every protocol version accepts.
- Every probe call and the `daemon start` run are bounded (`CALL_LIMIT_MS`, `START_LIMIT_MS` in `index.ts`). A call past its limit counts as no answer, but a `listening` call past it counts as still listening. A `daemon start` past its limit is a failed start.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`). Change both ends together.
- Restart mode (`--restart --pid`, ADR 0099 §6) is no update: the daemon launches it apart from an update's state, so it shows in no update field and emits no event.
- A worker's `daemon start` passes `--local`, in both modes, so a `SIMLOCK_URL` left in the daemon's environment cannot make it remote.
- `--with-worker` (a gateway's update only, ADR 0125 §10) installs once, then stops the worker, waits for its socket to refuse, and stops the gateway; it backs up both roles' databases, starts the worker (`--local`), then the gateway, and rolls both back, with a result file in each folder, if either is not running the target. A worker still listening after `STOP_LIMIT_MS` ends the run with the old version reinstalled, the gateway never stopped and a `failed` line at `restarting`.
- A rollback still exits 1. A failed rollback goes to stderr, which is `daemon.log`.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Its pid is not known to the probe, so only the old daemon's `--pid` gets SIGKILL at the stop limit.
