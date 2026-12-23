# Updater

Does: the process a daemon starts to install a Simlock version with npm and restart the role's daemon, or only to restart it (`--restart`); it rolls back a version that does not start.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk.
- Nothing is stopped before the install succeeds. A rollback reinstalls nothing once the package folder is gone.
- "Stopped" is a refused connection, and for the old daemon an exited pid, never a failed handshake: a daemon that accepted `daemon.stop` still holds the socket and the databases while it settles.
- Once the old pid is gone, what answers is a daemon another command started: a restart then starts none; an update keeps only a running one of the new version.
- `socketHeld` is the one check that a daemon is behind a socket.
- The databases are copied only after the stop, into an `update-backup` emptied first, and restored only when nothing holds the socket. A daemon that never stops leaves the copy there, and the rollback fails.
- An update outlives its daemon: no broken pipe or refused `stop` ends it.
- `updater.json` in the root folder names the one updater that installs, for both roles. It counts only while its pid is an updater (`liveUpdater`).
- The probe's `state` is `daemon.update` with `query`, a call every protocol version accepts.
- Every probe call and the `daemon start` run are bounded: past the limit a call is no answer, `listening` is still listening, a start is failed.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`): change both ends together. A failed install goes to both; the daemon that reads the line removes the file.
- Restart mode (`--restart --pid`, ADR 0099 §6) is no update: it shows in no update field, emits no event and takes no lock.
- A worker's `daemon start` passes `--local`, so a `SIMLOCK_URL` in the daemon's environment cannot make it remote.
- A rollback exits 1. A failed one is logged to `daemon.log`.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Only `--pid` gets SIGKILL, and only when its command line proves it; else the restart fails, or the update rolls back.
- **A `daemon stop` before a restart's helper has ended may be followed by the helper's start.**
- **A daemon started again during an install shows no update**, so its `daemon stop` prints no notice.
