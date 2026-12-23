# Updater

Does: the process a daemon starts to install a Simlock version with npm and restart the role's daemon, or, with `--restart`, to restart it with no install; it rolls back a version that does not start.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk, so the whole updater must be loaded before it starts.
- Nothing is stopped before the install succeeds.
- "Stopped" is an exited pid and a refused connection, never a failed handshake: a stopping daemon still holds the socket and the databases.
- Once the old pid is gone, what answers is a daemon another command started. A restart keeps it, an update only at the new version, a rollback never.
- The updater's record (`ports/service/restart-record.ts`) is how `daemon stop` reaches it: marked, it starts nothing more and rolls nothing back.
- `socketHeld` is the one check that a socket still has a daemon behind it. The daemon's shared-install check uses it too.
- The databases are copied only after the stop, into an `update-backup` emptied first, and restored only from this run's copy and when nothing holds the socket. A daemon that never stops leaves the copy there, and the rollback fails.
- The probe's `state` is `daemon.update` with `query`, a call every protocol version accepts.
- Every probe call and the `daemon start` run are bounded (`CALL_LIMIT_MS`, `START_LIMIT_MS` in `index.ts`). A call past its limit counts as no answer, but a `listening` call past it counts as still listening. A `daemon start` past its limit is a failed start.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`). Change both ends together.
- Restart mode (`--restart --pid`, ADR 0099 §6) is no update: the daemon launches it apart from an update's state, so it shows in no update field and emits no event.
- A worker's `daemon start` passes `--local`, in both modes, so a `SIMLOCK_URL` left in the daemon's environment cannot make it remote.
- A rollback exits 1. A failed one goes to stderr, which is `daemon.log`.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Its pid is unknown: only `--pid` gets SIGKILL, when its command line still proves it.
- **Only the CLI's `daemon stop` marks the record**, not `stopDaemon()` or a SIGTERM.
