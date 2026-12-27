# Upgrade from the last npm release

Needs: worker home, gateway home, iOS, Android. Docs: `worker/daemon.mdx`, `worker/change-a-setting.mdx`, `reference/cli.mdx`, `concepts/security-model.mdx`.

## Setup

1. `$WORKER` does not exist yet; else BLOCKED. The archive's version differs from `$PREVIOUS`: a build with the same one is repacked
   with the next patch number first, or step 12 has nothing to install.
2. From /tmp: `npm install --prefix $RUN/old simlock@$PREVIOUS`. `$OLD` is `$RUN/old/node_modules/.bin/simlock`.

## Steps

1. `$SL daemon stop` with nothing running.
2. With `$OLD`: set the worker config, `daemon start`, then lease and release once each: iOS full,
   iOS `--mode slim`, Android. Record each time to grant and the seeds in `status --json`.
   Then `daemon stop` and write `$WORKER/config.json` by hand with the old names, `limits.maxRunning` 3,
   `ramBudget.iosBytesPerDevice` 8589934592, `eventLog.rotateBytes` 5, `nope` 1,
   `ios.slim.categories` `["siri", "store", "nope"]` and `ios.slim.include` `["com.apple.apsd"]`, with no
   `ios.slim.except` or `ios.slim.keep`, keeping the other keys of the config. Keep a copy of the text as `$RUN/old-config.json`. The newest published `$OLD` may already
   refuse an old name; the file is written by hand for that reason.
3. With `$SL`: `daemon start`, `status`, `doctor`, `config get capacity.config.limits.maxRunning`,
   `config get ios.slim.except`, `config get ios.slim.keep`, `catalog --json`. Wait for
   `config.json now has the new setting names` in `daemon.log`.
4. Lease and release the same three kinds again with `$SL`. Record each time to grant.
5. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4721/`; `$SL events --since 1h`.
6. `cat $WORKER/config.json`; `stat -f %Lp $WORKER/config.json.before-*`; `diff $RUN/old-config.json
   $WORKER/config.json.before-*`; `$SL config set limits.maxRunning 4`;
   `$SL config set ios.slim.categories '["siri"]'`; `$SL daemon restart`, then `cat` and
   `ls $WORKER` again.
7. `$SL daemon stop`. Put `$RUN/old-config.json` back, `rm $WORKER/config.json.before-*`, then `chmod 444 $WORKER/config.json`, `$SL daemon start`,
   and read `daemon.log` and `cat $WORKER/config.json`. `chmod 644` it, then `daemon stop`.
8. Make `$RUN/kept/config.json` hold the old text, `mv $WORKER/config.json $WORKER/config.json.hold`, `ln -s
   $RUN/kept/config.json $WORKER/config.json`, `rm $WORKER/config.json.before-*`, `$SL daemon start`, then
   `ls -l $WORKER/config.json*` and `cat $RUN/kept/config.json`.
9. `$SL daemon stop`. Put the old text back as a plain file, `rm $WORKER/config.json.before-*`, hold the HTTP
   port with `nc -l 127.0.0.1 <http.port> &`, `$SL daemon start`, then `kill %1`; read `daemon.log`,
   `cat $WORKER/config.json`, `ls $WORKER`. Remove `$WORKER/config.json.hold`, keep the old text in
   `$WORKER/config.json`, `rm $WORKER/config.json.before-*`, and `$SL daemon start` once more.
10. Gateway: `shasum $WORKER/config.json`, then `$SL daemon stop`. Write `$WORKER/gateway/config.json` by hand
    with `eventLog.rotateBytes` 5123457, `log.level` `info` and `http.port` 4720 (`SIMLOCK_HOME` stays `$WORKER` for this step, so the gateway's folder is `$WORKER/gateway`); keep its text as `$RUN/old-gateway.json`. `$SL
       --gateway daemon start`, wait for `config.json now has the new setting names` in `$WORKER/gateway/daemon.log`,
    then `cat` the file, `diff $RUN/old-gateway.json $WORKER/gateway/config.json.before-*`, `stat -f %Lp` both,
    `shasum $WORKER/config.json`, and `$SL --gateway daemon stop`. Then `$SL --gateway daemon start` again, so
    that it starts a daemon and does not reach the one that ran, and read the log and `shasum` the file once more.
    `$SL --gateway daemon stop`.

11. `$SL daemon start`, `$SL update --version 0.5.0`, `$SL status`.
12. A real release from npm, with the check of who built it on. In one shell with `npm_config_prefix=$RUN/global`,
    `SIMLOCK_HOME=$RUN/update-home` and `G=$RUN/global/bin/simlock`, from /tmp: `npm install -g --ignore-scripts <archive>`,
    `$G --gateway config set http.port 4722`, `$G --gateway daemon start`, `$G update --gateway --version 0.4.0
    --allow-downgrade`, `$G --gateway status`, then `$G update --gateway --version 0.12.0 --allow-downgrade` for at most
    3 minutes, `npm ls -g simlock` and `cat $RUN/update-home/gateway/daemon.log`. End with `$G --gateway daemon stop`.
13. Go back to `$PREVIOUS` as `worker/daemon.mdx` ("Go back to an older version") says, with `$OLD` in place of the npm install. First
    `$SL baseline save rc-back --lease <id>` on an iOS lease, lease one more iOS simulator and keep it, `$SL daemon stop`, put the settings
    copy back and `$OLD daemon start` with `state.db` still there. `$OLD status`, `$OLD doctor`, `$OLD component list`, `$OLD baseline list`,
    `$OLD config get limits.maxRunning` (`capacity.config.limits.maxRunning` when `$PREVIOUS` has the new names), and
    `$OLD lease --platform ios --baseline rc-back`; release both leases. Where the page says that `$PREVIOUS` cannot read the database,
    it must refuse instead: compare `shasum $WORKER/state.db` before and after, then follow the page's steps but the deletion of orphans. Go forward again,
    `$SL status`, `$SL baseline list`, `$SL lease --platform ios --baseline rc-back`; release it and remove `rc-back`.

## Must see

- Step 1: Exit 0, says no daemon runs.
- Step 3: The daemon starts on the old home: no migration error in `daemon.log`; `doctor` passes. `limits.maxRunning` 3 is in force, as `capacity.config.limits.maxRunning`.
  `ios.slim.except` lists the 14 categories other than `siri` and `store`, `ios.slim.keep` lists `com.apple.apsd`, and
  the catalog's `slimCategories` for iOS are `siri` and `store`, the ones the old file turned off.
- Step 4: Every lease reuses its seed: no new seed make in events or the log. A kind whose seed step 2 made is granted faster than then.
- Step 5: 200; the leases from step 2 are still in the history.
- Step 6: `config.json` has the new names, `nope` is still in it, and `eventLog.rotateBytes` is gone. The backup is
  mode 600 and `diff` prints nothing. `daemon.log` has one line for each name that moved or was dropped and one
  that says where the old file is, none holding a value but the dropped category name, as
  `ios.slim.categories.nope was dropped`. `config set limits.maxRunning 4` and
  `config set ios.slim.categories` exit 2 as an unknown key and change nothing. After the restart the log has no such line again and `ls` shows one backup, unchanged.
- Step 7: `config.json` is as it was, with no backup; the daemon runs with 3 and `daemon.log` warns that the file
  is read-only.
- Step 8: `config.json` is still a link; `$RUN/kept/config.json` has the new names; the backup is beside the link.
- Step 9: With the port held, the start fails and `config.json` is as it was with no backup. The last start
  rewrites the file again.
- Step 10: The gateway's file has `eventLog` with no `rotateBytes` and `log.level` `info`; its backup is mode 600
  and `diff` prints nothing; the worker's file has the same `shasum` as before; the second start writes nothing and
  logs no value.
- Step 11: Exit 2 with `UPDATE_DOWNGRADE`, naming `--allow-downgrade`; `status` shows the new version and no update.
- Step 12: 0.4.0 exits 2 with `UPDATE_NOT_VERIFIED`, and the gateway goes on running the new build. 0.12.0 prints
  `Installing simlock@0.12.0`, and `npm ls` names it. It may refuse to start on a newer `state.db`, and an unpublished
  build cannot be put back from npm then: the log says both, and neither is a failure.
- Step 13: `$OLD` runs on the same `state.db` with the settings of step 2 (`limits.maxRunning` 3). The kept lease, the devices, seeds and
  `rc-back` are there, `component list` counts the leased simulator on its runtime, and a lease from `rc-back` is granted. Where the page says it cannot read the
  database, it refuses with the page's message, exit 1, `state.db` byte for byte as before, and nothing the page does not name is lost after the steps.
  Back on `$SL` the devices, seeds and `rc-back` are there again and a lease from `rc-back` is granted.

## Failure

- A migration error, a new seed for a kind that had one, a lost history row, or a doctor check that fails on the new build.
- In step 12 an `UPDATE_NOT_VERIFIED` or `UPDATE_RESOLVE_FAILED` for 0.12.0, or 0.4.0 installed.
- `config.json` has an old name after step 3 or a new name is missing, the backup is missing, differs or is readable
  by others, the old file is rewritten in step 7, 8 or 9 in a way the step does not allow, a link is replaced by
  a file, or a value other than the dropped category name shows in `daemon.log`.

Take `nope` out of `config.json` by hand, then put slimming back to every category for the scenarios that follow: `$SL config set ios.slim.except '[]'`,
`$SL config set ios.slim.keep '[]'`, `$SL daemon restart`. Leave the worker running for the next scenario.
