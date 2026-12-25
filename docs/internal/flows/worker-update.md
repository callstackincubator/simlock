# Worker update

Modules: [gateway](../../../src/gateway/AGENTS.md).

`worker.update` sends `daemon.update` over that worker's uplink, bounded at 90 s
(`UPDATE_UPLINK_BOUND_MS`, `src/gateway/dispatcher.ts`; `WORKER_NOT_CONNECTED` at the limit), then
refreshes the view. An unknown id → `UNKNOWN_WORKER`; a disconnected one →
`WORKER_NOT_CONNECTED`. An `incompatible` worker gets the same frozen call.

An older version is refused with `UPDATE_DOWNGRADE` in two places (ADR 0147 §7, ADR 0142 §8), before npm is asked:

- Without `allowDowngrade`, whoever sends `daemon.update` refuses it: the CLI, `POST /v1/update` and the gateway's `worker.update` first ask
  the daemon with `query` which version it runs (`checkDowngrade`, `src/contract/grammar/version-order.ts`). The frozen call
  carries no flag, so `updateDaemon()` and an older CLI go back unasked.
- The worker refuses one that comes over its gateway's link, unless its own `gateway.allowDowngrade` is on (`src/daemon/dispatcher-admin.ts`).
  `settings.set` over that link cannot change the key.

A release that cannot read this daemon's databases is refused with `UPDATE_DATABASE_NEWER` (ADR 0147 §8), after the version is known
and before the install is checked, so before any lease is held (`databaseRefusal`, `src/daemon/stored-databases.ts`):

- One `npm view` gives the version and `simlock.databases`, and the daily check reads the same call. A release without the list, one whose
  list cannot be read or that lacks a part refuses nothing, and the rollback stays the net.
- It is compared with the versions in the files, every part in them. A file that cannot be read is logged and not compared.
- An update with `withWorker` compares the worker's files in the gateway's own home too, and the text says whose file it is. The files of a role that is stopped are not looked at.
- An automatic update asks npm once per release. A lone worker and a gateway skip theirs as `database-newer`. A worker that answers it is skipped for the round with no
  halt: its files say nothing about the release or the other workers, and a halt would come back after each `resume`.

Who built the release is checked last (ADR 0147 §1, §4, §6): after the version, the databases and the install, and before any lease is
refused or event emitted (`src/daemon/update-coordinator.ts`):

- `NodeReleaseCheck` (`src/ports/service/release-check.ts`) runs `npm run -g release-check` in Simlock's own package folder, so npm hands its proxy and
  certificate settings over in the environment and reads no `package.json` or npmrc of the data folder. `src/ports/service/release-check/start.ts` renames them and starts `src/ports/service/release-check/main.ts`, since Node
  reads certificates only at its start. That one alone loads `sigstore`. It asks npm's registry, then sigstore, and prints one JSON line, which is read as untrusted.
- `src/ports/service/release-check/statement.ts` holds who counts as ours. Whatever is wrong with a statement, and a 404, is `UPDATE_NOT_VERIFIED`; whatever kept one from being read is
  `UPDATE_RESOLVE_FAILED`, a crash included. Neither text holds words of a server or a proxy's address.
- It has 20 s with its start, and a stop of the daemon ends it, so with npm's two calls a worker answers within its gateway's 90 s.
- The signed hash is kept in the run over a wait for leases and handed to the updater as `--sha512`. A release that was proved is not asked about again while the daemon runs:
  an automatic update that waits for leases looks at every tick.
- With `update.verify` false no server is asked and the updater gets no hash. A worker that starts so also forgets the release it could not prove; a halted rollout still waits for `resume`. A joint update is checked once, under the gateway's setting.
- **Automatic updates.** A lone worker keeps an `UPDATE_NOT_VERIFIED` release as `failed` with `notVerified` in `auto-update.json`, says `not-verified` once and leaves it until a newer release
  or `resume`; after `UPDATE_RESOLVE_FAILED` it waits 15 minutes, a new window or `update now`. The rollout halts on the first, from a worker (`worker-failed`) or for the gateway's own update
  (`gateway-failed`), and skips on the second for the round.

A call that meets a running update follows it, whatever version it names. The rollout sends only newer versions; a worker that refuses one as older is skipped for the round, with no halt.

- A view with `update` set, or held by the fleet rollout (`held`), is skipped by routing: the request waits, it does
  not end `NO_CAPACITY`.
- The update and the drain set are separate: an update never calls `setDrained`, and
  `update: null` from the next status clears the view.
- `daemon.update` on the gateway itself goes through the `update` option
  (`src/daemon/update-coordinator.ts`): no lease wait, straight to installing. Under `update.auto` the rollout (`src/gateway/fleet-rollout.ts`) starts it, only once no counted worker is behind and no fleet request waits, and sends each worker the same `daemon.update` with the gateway's version.
- A `daemon stop` before `installing` ends the update. Past that the updater goes on without the daemon: it
  starts the new version or rolls back. A failed install starts nothing and is reported by the next
  daemon, or by the running one when the updater ends ([updater](../../../src/updater/AGENTS.md)).

## Download, then switch

The updater installs in two npm runs (ADR 0147 §2), both under the stage `installing`, while the old daemon still runs:

1. `npm.download` puts the version into `update-download` in the role's data folder, with an npm prefix and cache of its own there; the prefix is removed at once, so the install has its room. The folder is emptied first, and what a killed updater of the other role left goes too: the lock makes this updater the only one.
2. `npm.install` with `downloaded` runs `npm i -g --offline` from that cache. Before each such install `npm.downloadedHash` must name the hash that was signed (`differsFromSigned` in `src/updater/index.ts`).

**Why that binds the bytes.** npm refuses a package that has not the hash its registry named for it. `downloadedHash` has npm write a lockfile offline from the same cache, which is the same resolution as the install's, and reads that hash from it. With it equal to the signed one, as one whole text, the install can use no other bytes. `npm view` and `npm pack` do not serve: they read the registry's full document, and an install reads the short one.

- **Which install is which.** The new version always comes from the download, also when it is put back under a daemon that a command started on it (`reinstall`). The old version comes straight from the registry, unchecked, since a machine that is down must come back.
- **The folder goes** before a failure is written, before the databases are copied (both may need the room), and in any case at the updater's end. For a joint update it stays until the worker has stopped, because until then the new version may have to be put back.
- **npm's settings.** Every npm call is a global one (`-g`), so npm reads the user's and the global npmrc, and no project's: neither an `.npmrc` in the data folder nor one of a project around it. A download and `downloadedHash` name the `globalconfig` of the user's own prefix, because npm otherwise looks for it under the one they give.
- **Limits.** The download has 10 minutes and the offline install 4, so with a stop and a start an updated worker is still back within the rollout's 30 minutes, and `simlock update` waits 20 minutes for a daemon that does not answer.

**Known gap: a registry that forbids caching.** npm keeps no package list that a registry sends with `Cache-Control: no-store`, so the offline install fails with `ENOTCACHED` and nothing changes. The same goes for a user who set npm's `offline`.

## A gateway and the worker of its install

The worker that reports the gateway's `host.install` (ADR 0125 §10) is no counted
worker: the rollout never makes it the canary or sends it `daemon.update`, and the daily check
leaves it out of the oldest worker. A connected view with no status read yet (no `health`) has no known install: the rollout and the daily check (`statusRead` in `src/gateway/fleet-rollout.ts`) neither count, hold nor send it an update, and the gateway's own update waits for the read, with a `workers-behind` skip that names the worker once it took 10 minutes; a worker one release older sends no install and counts from its first read. One sent an update before its `host.install` arrived leaves the
rollout's watch (`forgetJoined` in `src/gateway/fleet-rollout.ts`) at the next tick, as the updater stops it. When the gateway's turn comes the rollout holds it until
idle (released with a `busy` skip after 30 minutes). That hold keeps only the gateway's routing away, so the worker is
then asked over its uplink (`update.hold`, `src/daemon/gateway-update-hold.ts`) to refuse its own agents too: under its lease
lock it answers whether it is idle, and from then on a new lease request gets `DAEMON_UPDATING` until the updater stops it,
the gateway gives the hold back (a cancelled or failed update) or the uplink closes; a worker that reconnects while the updater installs is asked again. Then the rollout starts one updater with
`withWorker`, which downloads and installs once, stops the worker then the gateway, starts the worker then the
gateway, and rolls both back, with a result file in each folder, if either does not start. The worker it starts reads `updater.json` before its first request and refuses new leases until that updater has ended (`readResultFile` in `src/daemon/update-coordinator.ts`), as the rollback puts its old database back; it shows the update as `restarting` meanwhile. One
`updater.json` names it for both roles (`withWorker`), so `daemon stop` and `daemon uninstall` of the worker know of it.
When another command has started the gateway on the new version meanwhile, that gateway and the install stay: a worker
that does not start is reported in both folders and stays down.
A worker that does not stop within 10 minutes leaves the gateway running, and the old version goes back on disk, unless a command has started either daemon on the new one.

The launch needs a worker that runs in the gateway's own `SIMLOCK_HOME` (`otherRoleRunning` in `src/daemon/update-coordinator.ts`); with none, the install check refuses with `UPDATE_SHARED_INSTALL` and the rollout skips `shared-install` before it holds the worker. The window and S1's `now` are read again, through `canStart`, after the install check and the pending write; a start that finds it closed is cancelled and releases the hold.

**Known gap: two Macs of one host name and npm path report one install id.** With both connected neither is taken for the gateway's own worker, and the gateway skips its own update as `shared-install`.

**Known gap: the install id is a claim.** A worker with a valid token that reports the gateway's install id is taken for the local worker. It is then not updated automatically, it can hold off the gateway's own automatic update, and a local worker in the gateway's home is restarted without its idle hold.

**Known gap: a lost uplink ends the joint update's hold.** When the worker on the gateway's Mac loses its link while the updater installs, a local agent can take a lease before the gateway asks for the hold again. The updater still restarts that worker: the lease goes on, but what ran on it is interrupted.
