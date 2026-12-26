# Automatic updates and what doctor warns about

Needs: worker home, gateway home, npm's registry. Docs: `reference/cli.mdx` ("Automatic updates"), `worker/daemon.mdx`, `gateway/maintain-workers.mdx`, `troubleshooting/worker.mdx`.
Fast tests (do not widen): `e2e/update/update.e2e.test.ts`, `e2e/update/release-check.e2e.test.ts`.

A build no older than npm's latest has nothing to install. This brief proves the switches and that nothing is installed; the
install itself is in `01-upgrade.md` and the fast tests.

## Setup

1. Set `npm_config_prefix=$RUN/auto`, `SIMLOCK_HOME=$RUN/auto-home` and `G=$RUN/auto/bin/simlock` in every shell call that uses `$G`. From /tmp:
   `npm install -g --ignore-scripts <archive>`, `$G --gateway config set http.port 4722`, `$G --gateway daemon start`.
2. Start the gateway of `$GATEWAY` and join `$WORKER` to it with a new join token, as `gateway/add-a-worker.mdx` says.

## Steps

1. `$G --gateway update status`; `... update pause`; `... update now`; `... update resume`.
2. With `$G --gateway`: `config set update.window 99:00`; `config set update.auto newest`; `config set update.auto latest`; `config set update.window 22:00-02:00`;
   `$G --gateway daemon restart`; `$G --gateway update status`; `$G --gateway status`.
3. `$G --gateway update pause`; `$G --gateway daemon restart`; `$G --gateway update status --json`; `... update resume --json`; `... update now --json`.
4. The daemon looks for an update every 5 min, counted from its start. Wait 6 min. `npm ls -g simlock`; `$G --gateway status`; `grep -c '"level":"error"' $RUN/auto-home/gateway/daemon.log`.
5. `$G --gateway config set update.verify false`; restart; `$G --gateway doctor`; set it back, restart, `$G --gateway doctor`; `node --version`.
6. On the joined worker (`SIMLOCK_HOME=$WORKER`): `$SL config set update.auto latest`, `$SL daemon restart`, `$SL update status`, `$SL update pause`.
   Set `update.auto` back to `off`, remove the worker's `gateway` keys and restart it; revoke the token and stop the gateway of `$GATEWAY`.
7. `$SL component list --available` and `--json` on the worker. `$G --gateway daemon stop`.

## Must see

- Step 1: `Automatic updates: off`; `pause` and `now` are `BAD_REQUEST`, exit 2, naming `update.auto`; `resume` works.
- Step 2: The first two are refused and change nothing; status names the policy, the window and the minimum age.
- Step 3: `paused` is still true after the restart; `resume` clears it.
- Step 4: The same version, no failed update, no error in the log.
- Step 5: `update-unverified` is there while the check is off, and gone after. `node-lacks-security-fixes` shows only when this Node is
  behind the release it names.
- Step 6: `status` says that the gateway manages the updates; `pause` is `BAD_REQUEST` with `this worker's updates are managed by its gateway`.
- Step 7: Versions with sizes for both platforms, and nothing is downloaded.

## Failure

- An install nobody asked for, a pause lost over a restart, a warning without a remedy, or `INTERNAL`.
