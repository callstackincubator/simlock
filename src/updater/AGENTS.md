# Updater

Does: the process a daemon starts to install a Simlock version with npm and restart the role's daemon, or only to restart it (`--restart`); it rolls back a version that does not start.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk.
- Nothing is stopped before the install succeeds. A rollback reinstalls nothing once the package folder is gone.
- "Stopped" is a refused connection, and for the old daemon an exited pid, never a failed handshake: a daemon that accepted `daemon.stop` still holds the socket and the databases while it settles.
- Once the old pid is gone, what answers is a daemon another command started: a restart then starts none; an update keeps only a running one of the new version.
- `socketHeld` is the one check that a daemon is behind a socket.
- The databases are copied only after the stop, into an `update-backup` emptied first, and restored only when nothing holds the socket. A daemon that never stops leaves the copy there, and the rollback fails.
- No broken pipe or refused `stop` ends an update. In restart mode a `stop` that cannot be asked ends the restart: a daemon that is gone was stopped meanwhile, and none is started.
- `updater.json` in the root folder names the one updater that installs, for both roles. It and `restart.json` count only while the pid is an updater.
- The probe's `state` is `daemon.update` with `query`, a call every protocol version accepts.
- Past its limit a probe call is no answer, `listening` is still listening, a `daemon start` is failed.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`): change both ends together. A failed install goes to both; the daemon that reads the line removes the file.
- Restart mode (`--restart --pid`, ADR 0099 §6) is no update: no update field, event or lock. `restart.json` in the role's folder names it from before the stop to its end, and keeps a failure's reason: `daemon restart` and `daemon stop` wait on it (`readRestart`).
- A worker's `daemon start` passes `--local`, so a `SIMLOCK_URL` in the daemon's environment cannot make it remote.
- A rollback exits 1. A failed one is logged to `daemon.log`.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Only `--pid` gets SIGKILL, and only when its command line proves it; else the restart fails, or the update rolls back.
- **A `daemon stop` right after a restart by a daemon of a release without `restart.json` may be followed by its start.** With the file there is no gap: a helper that comes after the stop finds no `admin.token`, and `daemon stop` reads the file again once the daemon is gone.
