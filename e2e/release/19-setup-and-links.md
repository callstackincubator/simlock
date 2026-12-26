# Setup, a dead link and a silent worker

Needs: iOS, python3. Docs: `reference/cli.mdx` ("simlock setup"), `gateway/setup.mdx`, `gateway/add-a-worker.mdx`.
Fast tests (do not widen): `src/cli/index-setup-gateway.test.ts`, `src/cli/index-setup-join.test.ts`, `src/cli/index-service-change.test.ts`.

## Setup

1. Stop the daemons of `$WORKER` and `$GATEWAY`. `H=~/.simlock-rc-own` does not exist yet; else BLOCKED: it is not this run's.
   Every command below has `SIMLOCK_HOME=$H`. `$TOOLS` is `e2e/release/tools` of the checkout.
2. `$SL config set http.port 4723`, `$SL config set drivers.android.adbServerPort 5059`, `$SL --gateway config set http.port 4724`.

## Steps

1. `$SL setup --as gateway+worker --json` twice, then `$SL --gateway worker list` and `$SL --gateway token list`.
2. Relay: `python3 $TOOLS/half-open-relay.py 4724 127.0.0.1 4724 ::1 > $WORK/relay.log 2>&1 & echo $! > $WORK/relay.pid`.
   `$SL config set gateway.url ws://localhost:4724`, `$SL config set gateway.localLeases deny`, `$SL daemon restart`; wait until
   `$SL --gateway worker list` says `connected`. `$SL --gateway lease --platform ios --detach --ttl 20m`: a worker in use is not
   restarted, and its address is the gateway's own, so setup meets the dead link. Keep `shasum $H/config.json` and the ids in `$SL --gateway token list`.
3. `kill -USR1 $(cat $WORK/relay.pid)`; at once `time $SL setup --as gateway+worker --json`; then `$SL --gateway worker list`,
   the `shasum` and the token ids again. Wait until `$SL --gateway worker list` says `connected`, then do this step once more.
4. Release the lease and do step 3 once with an idle worker.
5. `kill -STOP $(lsof -t $H/daemon.sock)`. Then
   `python3 $TOOLS/stop-after.py INT 1 $SL setup --as worker --json`, the same with `TERM 3`, `HUP 3` and `INT 8`, and `INT 3` with
   `setup --as gateway+worker --json`. Keep stderr of each. `kill -CONT` the pid. `$SL daemon status`, `$SL --gateway worker list`, the `shasum` again.
6. Step 5 with the gateway stopped (`lsof -t $H/gateway/daemon.sock`) in place of the worker, and only `INT 1` and `TERM 3`, each with
   `setup --as gateway --json` and `setup --as gateway+worker --json`.
   Then a worker that goes silent while it is restarted: `$SL setup --as worker --json` in the background, `kill -STOP` the worker as
   soon as `$H/daemon.log` has the new daemon's first line, `kill -INT` the setup process after 3 s, and `kill -CONT` the worker.
7. In a terminal (`expect` or `tmux`), `$SL setup` with the worker stopped by `kill -STOP`: press Ctrl-C at the first wait. `kill -CONT` it.
8. `$SL nuke --delete-devices --yes`, `$SL daemon stop`, `$SL --gateway daemon stop`, `kill $(cat $WORK/relay.pid)`; remove `$H`.
   Start the daemons of `$WORKER` and `$GATEWAY` again.

## Must see

- Step 1: The worker is `connected`; one worker token after two runs; no `slk_` in any output.
- Step 2: The lease is granted through the relay.
- Step 3: Setup ends within 75 s, both times: exit 0 with the join `unchanged`, or exit 1 saying that it cannot tell. Either way the
  `shasum` and the token ids are as before, `gateway.localLeases` is still `deny`, and the worker is `connected` again within 60 s.
- Step 4: The token ids are as before and the worker is `connected`.
- Step 5: Each command ends within 15 s of its one signal, with exit 130 for each signal.
  Its text on stderr says that the worker had not answered, and how to check, start and look at it. `INT 8` also has the line that it
  still waits. After `CONT` the worker runs, is `connected`, and the `shasum` is as before.
- Step 6: The same for the gateway, whose commands have `--gateway`. The restarted worker: exit 130, or exit 1 when it says that the
  worker does not say that it runs, with a text that says how to check.
- Step 7: Exit 130 within 15 s, the cursor and the terminal's echo are back.
- Step 8: No daemon, relay or device of `$H` is left.

## Failure

- A working token revoked, `gateway.localLeases` or the token changed in steps 3 to 7, a command that needs a second signal, a daemon that
  is down and not named, or `INTERNAL`.
