# Nuke one platform, then clean up

Needs: worker home, iOS, Android. Docs: `worker/free-disk.mdx`, `concepts/cleanup.mdx`. Run last.

## Setup

1. The worker holds at least one Android and one iOS device or seed (`$SL list`, `$SL status`); lease and release one of each if not.

## Steps

1. `$SL nuke --platform android --delete-devices --yes`; `$SL status --json`; `$SL doctor`.
2. `$SL nuke --delete-devices --yes` on the worker home.
3. Stop the worker and the gateway (`$SL daemon stop` with each `SIMLOCK_HOME`); remove `$WORKER`, `$GATEWAY` and `$RUN/cli`.
4. `xcrun simctl list devices booted`; `adb devices` on port 5037; `pgrep -fl "simlock|emulator"`.

## Must see

- Step 1: Android emulators and seeds of this home are gone; iOS ones are untouched; the daemon is healthy.
- Step 2: No device or seed of this home is left.
- Step 3: Both stop.
- Step 4: Only what was booted before the run; no emulator or daemon from the run.

## Failure

- A device of another home touched, an iOS device lost to the Android nuke, or anything left running.
