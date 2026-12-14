# Baselines and the warm pool

Needs: iOS. Docs: `concepts/baselines.mdx`, `worker/save-a-prepared-device.mdx`, `worker/warm-pool.mdx`, `concepts/warm-pool.mdx`.
Fast tests (do not widen): `src/daemon/dispatcher-baselines.test.ts`.

## Setup

1. `config set warmPool.enabled true` and `config set warmPool.baselineLearnAfter 2`, restart. No baseline named `rc-b1` (`$SL baseline list`).

## Steps

1. Lease iOS (P); write a marker with `defaults write`; `$SL baseline save "Bad Name" --lease <id>`,
   then `$SL baseline save rc-b1 --lease <id> --note "rc"`; `$SL baseline list --json`.
2. Lease `--baseline rc-b1` twice (Q, then R), releasing each; read the marker on each.
3. Within 2 min of the second release: `$SL status` (warm pool section).
4. Lease `--baseline rc-b1` and note the time to grant; while held, `$SL baseline remove rc-b1 --yes`.
5. In one Bash call: release that lease and at once `$SL baseline remove rc-b1 --yes`; repeat the remove until it succeeds (60 s at most).
6. `$SL lease --platform ios --baseline nope --no-wait --detach`.
7. Lease a plain iOS device and release it; note the grant time, then the time the warm pool starts its next boot (log and events).

## Must see

- Step 1: The bad name is `BAD_REQUEST` and the lease still holds; the save names platform, model, OS, mode and size and ends the lease; `list` shows version 1 and the note.
- Step 2: New UDIDs, each with the marker.
- Step 3: `rc-b1` learned, with one ready, booted copy.
- Step 4: A fast grant from the ready copy; remove answers `BASELINE_IN_USE` naming the lease.
- Step 5: Every answer is success, `DEVICE_BUSY` or `BASELINE_IN_USE`; never `INTERNAL`.
- Step 6: `UNKNOWN_BASELINE`, at once.
- Step 7: The refill waits about `warmPool.refillDelayMs` (default 60 s) after the grant.

## Failure

- `INTERNAL`, a copy without the marker, no learned copy, or a refill that ignores the delay.

Restore `baselineLearnAfter` and restart. Keep no baseline.
