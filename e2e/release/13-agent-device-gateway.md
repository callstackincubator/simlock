# agent-device through the gateway

Needs: the gateway from 11, iOS, Android, agent-device. Docs: `using-devices/agent-device.mdx` (the gateway part).
Fast tests (do not widen): `src/agent-device/gateway-front-restart.test.ts`.

## Setup

1. An agent token on the gateway; connect agent-device through the gateway as the guide says. Sessions rc-g1 and rc-g2.

## Steps

1. rc-g1: `open --platform ios`, `open com.apple.Preferences`, `snapshot`. rc-g2: `open --platform android`.
2. Three times: `devices` in rc-g1 and rc-g2 at the same moment.
3. Restart the worker (`$SL daemon stop && $SL daemon start`). rc-g1 `snapshot` every 5 s for up to 3 min; `$SL --gateway list --leases`.
4. Close rc-g1 and rc-g2; `$SL --gateway list --leases`.
5. Restart the worker and the gateway; `$SL --gateway list --leases` and the worker's `$SL list --leases`.

## Must see

- Step 1: Both open.
- Step 2: No "duplicate request id" and no error.
- Step 3: Recovers on the same lease. The iOS session may answer `SESSION_NOT_FOUND` until `open com.apple.Preferences` is run again, as the guide says.
- Step 4: Both leases end.
- Step 5: No lease on either side.

## Failure

- An error from concurrent sessions, no recovery in 3 min, or a lease left after close.

Stop the gateway. Stop the worker, remove its `gateway` keys and tags, start it.
