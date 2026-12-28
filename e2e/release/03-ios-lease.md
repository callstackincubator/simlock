# iOS lease, use, release

Needs: iOS. Docs: `getting-started/first-lease.mdx`, `concepts/slim-simulators.mdx`, `reference/configuration.mdx`.
Fast tests (do not widen): `src/drivers/ios/index.test.ts`.

## Steps

1. `$SL lease --platform ios --detach --ttl 10m --label rc-ios`. Note the UDID (A) and the time to grant.
2. `$SL simctl spawn <A> defaults write com.simlock.e2e marker m1`, then read it back.
3. `$SL simctl list devices` and a bare `xcrun simctl list devices`; `$SL list --leases` and `$SL status`.
4. Release. Poll `$SL simctl list devices` for 60 s. Lease again (B) and read the marker on B. Release.
5. `$SL lease --platform ios --mode slim --detach`; `$SL simctl spawn <udid> launchctl print-disabled system`;
   `$SL events --since 5m`. Release, then `ls -d /private/var/tmp/com.apple.CoreSimulator.SimDevice.<udid>` once it is gone.
   Lease again with `--needs widgets` and read `print-disabled` again. Release.
6. Lease `--mode slim --except store --detach`; count `launchctl list` lines against step 5. Release.
7. Refusals: `--except Store`, `--except nope`, `--except store --mode full`, `--platform android --except store`.
8. `config set ios.simulator.audio false`, restart, lease, `$SL simctl spawn <udid> notifyutil -g
   com.apple.springboard.volumestate` 10 s after the grant: iOS sets it too, 1 to 2 s after. Release, restore the key, restart.
9. In the installed package, `chmod a-x dist/vendor/simslim/simslim-darwin-*`. `$SL daemon restart`; `$SL doctor`;
   `$SL lease --platform ios --mode slim --needs widgets --detach` and its exit code; `$SL list --devices`;
   `$SL lease --platform ios --mode full --detach`. Release.
10. `chmod a+x` the same files, `$SL daemon restart`, `$SL doctor`, and the slim lease of step 9 again. Release.

## Must see

- Step 1: A booted simulator on the newest installed runtime.
- Step 2: `m1`.
- Step 3: A is in `$SL simctl list`, not in the bare list; `list --leases` and `status` show the label.
- Step 4: A is gone within 60 s; B is not A and has no marker; B's grant is not slower than A's.
- Step 5: Mode slim; a `device.slimmed` event with `simslimVersion`; `com.apple.linkd` and `com.apple.chronod` listed as
  disabled; one boot in the log; no folder left. With `--needs widgets` those two are not disabled and `com.apple.searchd` is.
- Step 6: Mode slim with the except list; more services than step 5.
- Step 7: Each refused with the code `reference/cli.mdx` gives.
- Step 8: Volume state `0` both times; no "Could not silence" warning.
- Step 9: The daemon starts; `doctor` prints `simslim-unavailable` and that it may not be executed; the slim lease is
  refused `MODE_UNAVAILABLE`, exit 12, naming simslim and `simlock doctor`, and no device was made; the full lease is granted `full`.
- Step 10: No simslim line in `doctor`; the lease is granted `slim`.

## Failure

- A slim lease granted `full` in step 9, a device served to two leases, a marker on a new lease, a slim device that booted twice, or a refusal with another code.
