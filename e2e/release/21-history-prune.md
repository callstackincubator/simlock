# The hourly prune of a full history

Needs: python3; no device. Docs: `reference/configuration.mdx` ("Logging and history").
Fast tests (do not widen): `src/history/history-prune.test.ts`, `src/history/history-prune.timing.test.ts`.

The prune comes one hour after the daemon starts. Start this brief before the others and read it when it ends: it has a gateway
of its own and may run beside them.

## Setup

1. `P=~/.simlock-rc-prune` does not exist yet; else BLOCKED. Every `$SL` of this brief runs with `SIMLOCK_HOME=$P`. `$SL --gateway config set http.port 4726`, `time $SL --gateway daemon start`.

## Steps

1. `python3 e2e/release/tools/watch-prune.py $P/gateway/history.db http://127.0.0.1:4726/ 300000 > $WORK/prune.log 2>&1 & echo $! > $WORK/prune.pid`.
   Read the log until it says `seeded`.
2. Do not restart this gateway. After 65 min read `$WORK/prune.log`, `$SL --gateway status` and `$P/gateway/daemon.log`.
3. `$SL --gateway events --since 2h`; `$SL --gateway stats`; `$SL --gateway daemon stop`; `time $SL --gateway daemon start`; `$SL --gateway status`.
4. `$SL --gateway daemon stop`; remove `$P`.

## Must see

- Step 2: `left 0`, `no answer 0 times`, and the slowest answer during the prune under 1000 ms, or no slower than twice the slowest before it.
  No error or warning about the history in the log.
- Step 3: Events of the last 2 hours are there and none of the seeded ones; the start takes no longer than twice the first one.

## Failure

- An answer that took over 3 s only during the prune, seeded events left after 70 min, or a lost event of this run.
