# Updater

Does: the process a daemon starts to install a Simlock version with npm and restart the role's daemon (and, with `--with-worker`, its worker), or only to restart it (`--restart`); it rolls back a version that does not start.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk.
- Nothing is stopped before the install succeeds. A rollback reinstalls nothing once the package folder is gone.
- "Stopped" is a refused connection, and for the old daemon an exited pid, never a failed handshake: a stopping daemon still holds the socket and the databases.
- Once the old pid is gone, what answers is a daemon another command started: a restart then starts none; an update keeps only a running one of the new version.
- `socketHeld` is the one check that a daemon is behind a socket.
- The databases are copied only after the stop, into an `update-backup` emptied first, and restored only when nothing holds the socket. A daemon that never stops leaves the copy there, and the rollback fails.
- No broken pipe or refused `stop` ends an update.
- `updater.json` in the root folder names the one updater that installs, for both roles. It and `restart.json` count only while the pid is an updater.
- The probe's `state` is `daemon.update` with `query`, a call every protocol version accepts.
- Past its limit a probe call is no answer, `listening` is still listening, a `daemon start` is failed.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`): change both ends together. A failed install goes to both; the daemon that reads the line removes the file.
- Restart mode (`--restart`) takes no lock: from before the stop `restart.json` in the role's folder names it, and keeps a failure's reason.
- A worker's `daemon start` passes `--local`: `SIMLOCK_URL` must not make it remote.
- A rollback exits 1. A failed one is logged to `daemon.log`.
- `--with-worker`: one lock and one rollback cover both roles; beside a gateway another command started, nothing goes back.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Only `--pid` gets SIGKILL, and only when its command line proves it; else the restart fails, or the update rolls back.
- **A restart by a release without `restart.json` may undo a `daemon stop` just after it.**
