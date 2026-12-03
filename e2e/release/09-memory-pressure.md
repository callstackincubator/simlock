# Memory pressure

Needs: iOS. Docs: `worker/capacity.mdx`, `reference/configuration.mdx` ("memoryPressure"), `reference/errors.mdx`.

## Setup

1. `config set warmPool.enabled true`, restart. One ready iOS device is warm (`$SL status`).

## Steps

1. `config set memoryPressure.clearAfterMs 0` and `memoryPressure.pauseWarming.minAvailablePercent 99`,
   restart. Watch `$SL status` and `$SL events --since 5m` for 1 min.
2. Also `memoryPressure.pauseNewDevices.minAvailablePercent 99`, restart. With no ready device:
   `$SL lease --platform ios --no-wait`; then `$SL lease --platform ios --timeout 30s`, and while it
   waits `$SL list --requests`.
3. Restore both percents (keep `clearAfterMs 0`), restart, lease iOS, release.

## Must see

- Step 1: Step `warming-paused`; the warm pool starts nothing and sheds a ready device; an event for the step change.
- Step 2: Step `new-devices-paused`; `NO_CAPACITY` exit 11; `QUEUE_TIMEOUT` exit 10; the request names memory as its reason.
- Step 3: Step back to normal; the lease is granted.

## Failure

- A step `status` does not show, a device booted while paused, or a code or exit unlike `errors.mdx`.

Restore `clearAfterMs` and restart.
