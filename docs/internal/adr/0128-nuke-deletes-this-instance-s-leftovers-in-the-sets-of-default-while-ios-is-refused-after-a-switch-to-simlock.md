# 0128. Nuke deletes this instance's leftovers in the sets of `default` while iOS is refused after a switch to `simlock`

- **Status:** Accepted
- **Date:** 2026-12-17
- **Issue:** [#2527](https://github.com/callstackincubator/simlock/issues/2527)
- **Narrows:** [ADR 0048](0048-an-ios-worker-may-keep-its-simulators-in-xcodes-device-set.md)
  §3 (the steps after a switch to `simlock`, and "that driver reaches neither
  Xcode's set nor the sources set of `default`"), and the paragraph of [ADR
  0001](0001-simlock-owned-device-roots.md) §6 that limits nuke over a refused iOS
  driver to Simlock's own set. Keeps the rest of §6 and ADR 0048 §2: a device in
  Xcode's set is Simlock's only when its durable mark names this instance.

## Context

An operator who ran under `deviceSet: default` and switches to `simlock` finds iOS
refused (`device-set-changed`): this instance's simulators are still in Xcode's set,
or its seeds in the sources set of `default`. ADR 0048 §3 told them to set the key
back, run `nuke --delete-devices` and `doctor --purge-orphans`, then switch again. The
daemon reads the key only at start, so the first nuke ran against a driver still
refused under `simlock`, whose cleanup driver (#2118) reaches Simlock's own set
alone, and deleted nothing (#2527).

## Decision

1. When the iOS driver refuses with `device-set-changed` under `simlock`, discovery
   offers a cleanup driver over the sets of `default`: the same driver, configured
   `default`, with the window setting off. It serves no lease.
2. `nuke --delete-devices --platform ios` deletes through it what the running
   `default` driver would own: the simulators in Xcode's set whose durable mark names
   this instance (`listManaged`), and the seeds and baselines its source table holds in the
   sources set of `default`. A baseline that cannot be deleted keeps its record, so nuke can
   be run again. A simulator with no mark, or another instance's mark, is never
   listed and so never deleted. This is a marked-only exception to the iOS rule that
   every `simctl` call under `simlock` names `--set`: the calls are the `default`
   driver's, unscoped, over devices that carry the mark.
3. The refusal's advice is that one command, then a daemon restart: iOS stays refused
   until the daemon starts again.

## Consequences

- A switch to `simlock` needs one command, not a switch back, a nuke, a doctor run and
  a second switch.
- The proof for a destroy under Xcode's set is the durable mark, read again by
  `revalidateRoot(device)` immediately before it; a set with no owned root has no
  root to prove, and a simulator whose mark does not name this instance is skipped.
- A recorded source is deleted only after the sources root is proven to exist and be
  ours, and the source's row names that set.
- Nuke marks the live registry record of a simulator it deleted as deleted.
- A throwaway with no mark stays in Xcode's set, and so does the row that names it: a
  later start under `default` deletes both.

## Alternatives

- Add the restart to the old three-step advice: rejected by the maintainer, who chose
  the one-command path (#2527).
- A cleanup driver that deletes unmarked simulators of Xcode's set: rejected, it would
  reach the user's own simulators (ADR 0048 §2).
