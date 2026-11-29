# Upgrade from the last npm release

Needs: worker home, iOS, Android. Docs: `worker/daemon.mdx`, `reference/cli.mdx`.

## Setup

1. `$WORKER` does not exist yet; else BLOCKED.
2. From /tmp: `npm install --prefix $RUN/old simlock@$PREVIOUS`. `$OLD` is `$RUN/old/node_modules/.bin/simlock`.

## Steps

1. `$SL daemon stop` with nothing running.
2. With `$OLD`: set the worker config, `daemon start`, then lease and release once each: iOS full,
   iOS `--mode slim`, Android. Record each time to grant and the seeds in `status --json`.
3. `$OLD daemon stop`. With `$SL`: `daemon start`, `status`, `doctor`.
4. Lease and release the same three kinds again with `$SL`. Record each time to grant.
5. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4721/`; `$SL events --since 1h`.

## Must see

- Step 1: Exit 0, says no daemon runs.
- Step 3: The daemon starts on the old home: no migration error in `daemon.log`; `doctor` passes and names
  the pinned agent-device version.
- Step 4: Every lease reuses its seed: no new seed make in events or the log, and each grant is faster than in step 2.
- Step 5: 200; the leases from step 2 are still in the history.

## Failure

- A migration error, a new seed for a kind that had one, a lost history row, or a doctor check that fails on the new build.

Leave the worker running for the next scenario.
