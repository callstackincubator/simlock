# Updater

Does: the process a daemon starts to install a version with npm and restart the role's daemon (with `--with-worker`, its worker too), or only to restart it (`--restart`); rolls back a version that does not start.

## Rules

- `main.ts` imports everything statically: the install replaces the files on disk.
- Nothing is stopped before the install succeeds. A rollback reinstalls nothing once the package folder is gone.
- The new version is installed only offline, from `update-download`, also when put back, only with the signed hash ([flow](../../docs/internal/flows/worker-update.md)).
- No install runs scripts (ADR 0147 §3).
- "Stopped" is a refused connection, for the old daemon also an exited pid, never a failed handshake: a stopping daemon holds socket and databases.
- Once the old pid is gone, what answers was started by another command: a restart starts none; an update keeps only a running one of the new version.
- `socketHeld` alone checks for a daemon behind a socket.
- A role's databases are copied right after its stop, into an `update-backup` emptied first, and restored only when nothing holds the socket. One that never stops fails the rollback; the copy stays.
- No broken pipe or refused `stop` ends an update.
- `updater.json` in the root folder names the one installing updater of both roles. It and `restart.json` count only while the pid is an updater.
- The probe's `state` is `daemon.update` with `query`: every protocol version accepts it.
- Past its limit a probe call is no answer, `listening` still listening, a `daemon start` failed.
- The daemon reads the updater's stdout, one JSON line per stage or failure, and `update-result.json` (`src/daemon/update-coordinator.ts`): change both together. A failed install goes to both; the daemon that reads the line removes the file.
- `--restart` takes no lock: from before the stop `restart.json` in the role's folder names it, and keeps a failure's reason.
- A worker's `daemon start` passes `--local`: `SIMLOCK_URL` must not make it remote.
- A rollback exits 1.
- `--with-worker`: one rollback covers both roles; beside a daemon another command started on the new version, nothing goes back.

## Known gaps

- **A new daemon that ignores `daemon.stop` is not killed.** Only `--pid` gets SIGKILL, if proved by its command line.
- **A worker that stops only after an update gave up on it stays down.**
- **A restart by a release without `restart.json` may undo a `daemon stop` just after it.**
