# Smoke: lease, run, release, restart, status

Needs: worker home, iOS, Android. Docs: `getting-started/first-lease.mdx`, `worker/monitoring.mdx`, `worker/daemon.mdx`.
Small and fast; run right after `01-upgrade.md`. The deep versions are 02, 03 and 04.

## Steps

1. `$SL status` and `$SL doctor`.
2. `$SL lease --platform ios --detach --ttl 5m --label rc-smoke-ios`; `$SL simctl spawn <udid> launchctl list | head -3`;
   `$SL list`; `$SL status`.
3. `$SL lease --platform android --detach --ttl 5m --label rc-smoke-android`; `$SL adb shell getprop ro.build.version.sdk`
   (no `-s`); `$SL list`.
4. `$SL daemon stop && $SL daemon start`; `$SL status`; `$SL list --leases`; run the commands of steps 2 and 3 again.
5. Release both. `$SL list --leases`; `$SL events --since 10m`.
6. `$SL instructions` and `$SL mcp` (`initialize`, then the server's `instructions` field; a here-doc piped in).

## Must see

- Step 1: Running; iOS and Android available; doctor has no failing check.
- Step 2: Granted with a UDID; the command runs; both labels show in `list` and `status`.
- Step 3: Granted with a serial; the bare `adb` reaches the leased emulator and prints a number.
- Step 4: Running again; both leases are still held with the same ids, and both commands still work.
- Step 5: No lease left; `lease.granted` and `lease.released` events for both.
- Step 6: Both texts tell an agent to lease from a baseline the operator named and not to install the same app
  again on its copy (feature #2306).

## Failure

- A lease lost across the restart, a bare `adb` that is ambiguous, or instructions that do not mention baselines.

Leave the worker running.
