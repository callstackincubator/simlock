# Daemon lifecycle on a real home

Needs: worker home. Docs: `worker/daemon.mdx`, `reference/cli.mdx`, `reference/errors.mdx`.
Fast tests (do not widen): `e2e/daemon-restart.test.ts`, `src/daemon/server.test.ts`, `src/cli/index.test.ts`, `src/cli/index-setup.test.ts`, `e2e/setup.test.ts`.

## Steps

1. `$SL daemon stop`, then `$SL daemon stop` again; `$SL --gateway daemon stop` with no gateway running.
2. Three times: `$SL daemon start && $SL daemon stop && $SL daemon start && $SL status`.
3. Start a lease that boots a device (`warmPool.enabled false`, restart first). While it boots, run
   `$SL daemon stop` and, during the stop, `$SL list` and `$SL status`.
4. `$SL daemon start`, `$SL doctor`, and `xcrun simctl --set <deviceSet path from status> list devices booted`.
5. From a second home: `SIMLOCK_HOME=$RUN/home2 $SL daemon start`; read its `daemon status`; remove `$RUN/home2`.
6. `stat -f %Lp $WORKER $WORKER/admin.token $WORKER/config.json`; `SIMLOCK_HOME=$RUN/home3 $SL config
   set log.level info`, then `stat -f %Lp $RUN/home3`; remove it.
7. In a terminal, `$SL setup`: keep use 1, choose "When you log in", then the defaults, but tick no version (Space takes the
   mark away). Run its closing command with `--json`. Log out and in, then `$SL daemon status`. Last, `$SL daemon uninstall`.
8. Set `HOME`, `SIMLOCK_HOME`, `npm_config_prefix` and `npm_config_cache` to new folders under `$RUN`, and put
   the prefix's `bin` on PATH. `npm i -g <tarball>`, then in a terminal `npx --package <tarball> simlock`. Choose
   "Only when an agent needs it", then Ctrl-C. Delete `$npm_config_cache/_npx`, then `simlock daemon restart`.
9. `df -h /`, then `$SL component list --available`. When it has a small version that fits, `$SL setup` again: tick it
   and press Ctrl-C while it downloads. Then `$SL status` until the install is gone, and `$SL setup --as worker
   --install <platform>:<version> --json`.

## Must see

- Step 1: Each stop exits 0 and says nothing runs; no INTERNAL, no ENOENT.
- Step 2: Every final `status` says running.
- Step 3: The stop waits for the boot; the lease ends in a grant or a documented error, never a hang;
  `list` and `status` answer `DAEMON_STOPPING`, as `errors.mdx` says, not `DAEMON_CONNECTION_LOST`.
- Step 4: No orphan or stalled device; no booted simulator without a record.
- Step 5: The second worker does not reach running; its refusal names the first worker's pid, folder and the stop command.
- Step 6: Homes are `700`, `admin.token` `600`.
- Step 7: The wizard ends with `Simlock is ready.`, and each step of its closing command is `unchanged`
  (`agents` is `skipped` on a machine with no coding agent).
  After the login, `daemon status` says the worker runs, and `Service: installed (launchd, ...)`.
- Step 8: "How will you use Simlock here?" is asked once. The restart after the delete works, and `ps` shows the
  worker running from the prefix, not from `_npx`.
- Step 9: Setup says that the worker may go on with the version, and exits 130. The last command answers `unchanged`
  for it and downloads nothing.

## Failure

- A worker left stopped, a hang, an undocumented code, a leftover device, or a mode wider than above.

Restore `warmPool.enabled` and restart.
