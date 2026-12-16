# Seed settles: soon after a new Android seed, and stopped by a new seed's make

Needs: iOS, Android. Docs: `worker/capacity.mdx` (seeds), `reference/events.mdx` ("seed.settle-"), `reference/cli.mdx` ("simlock seed").
Features: #2307 (Android settle soon after first lease), #2403 (a lease stops a background settle).

## Setup

1. `config set warmPool.enabled false`, restart. From `$SL catalog` and `$SL status --json`, pick an Android model
   and an iPhone model (installed OS) that have no seed on this worker yet, and one more Android model with none.
   Note them as ANDROID_A, IOS_B and ANDROID_C.

## Steps

1. `$SL lease --platform android --device "<ANDROID_A>" --detach --ttl 15m`. Hold it. Every 30 s for up to 8 min:
   `$SL events --since 15m` (seed events only). While a settle runs, `$SL adb shell getprop ro.serialno` (no `-s`).
2. After `seed.settle-ended` for ANDROID_A: release; lease ANDROID_A again; `$SL status --json` (its seed). Release.
3. `$SL lease --platform ios --device "<IOS_B>" --detach`; release. Wait until `seed.settle-started` for IOS_B with
   `trigger: background` (up to 5 min).
4. At once: `$SL lease --platform android --device "<ANDROID_C>" --detach --ttl 10m`, timed. `$SL events --since 5m`.
5. Release. Wait up to 10 min for IOS_B's settle to start again and end.

## Must see

- Step 1: `seed.settle-started` for ANDROID_A, `trigger: background`, while the lease is still held; then
  `seed.settle-ended` with `outcome: settled` (or `cap`); the bare `adb` answers with the lease's own emulator.
- Step 2: The second lease is a copy of the settled seed (`newSourceId` of step 1).
- Step 4: IOS_B's settle ends `outcome: aborted`, `reason: seed-make`; the Android lease is granted, no `PROVISION_FAILED`.
- Step 5: IOS_B is settled later (`seed.settle-ended`, `outcome: settled` or `cap`).

## Failure

- No settle while leases run, a settle that makes plain `adb` ambiguous, a lease that fails beside a settle, or a stopped settle that never comes back.

Restore `warmPool.enabled`, restart.
