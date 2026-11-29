# Signals and the queue

Needs: iOS. Docs: `concepts/queue-and-capacity.mdx`, `reference/cli.mdx` ("simlock lease").
Fast tests (do not widen): `src/cli/lease-connect-signal.test.ts`, `e2e/contention.test.ts`.

## Setup

1. Set iOS capacity to one device (`config get capacity` names the key), restart. Hold lease A (iOS) in the background.

## Steps

1. Lease B (`--agent-id rc-b`) waits; `$SL list --requests`. SIGTERM B.
2. `sleep 600 & echo $! > $WORK/p`; lease C `--bind-pid $(cat $WORK/p)` waits; kill that pid.
3. Three runs of lease D (`--agent-id rc-d`), each SIGTERMed once after 0.1, 0.5 and 1.0 s.
   3 s after each, `$SL list --requests`.
4. Release A. Wait 20 s; `$SL list --leases` and `$SL events --since 2m`.
5. Lease E in the background until granted; SIGTERM it; `$SL list --leases`.

## Must see

- Step 1: B is listed with a reason while it waits; after the signal it exits 0 at once and its request is gone; events show it cancelled.
- Step 2: C's request is cancelled and C exits.
- Step 3: Each run exits within 2 s of its one signal; no request of `rc-d` is left.
- Step 4: No grant to B, C or D.
- Step 5: E exits 0 and its lease is released.

## Failure

- A process that needs a second signal, a request that outlives its process, or a grant to a requester that is gone.

Restore capacity and restart.
