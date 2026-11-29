# agent-device on the worker

Needs: iOS, Android, agent-device. Docs: `using-devices/agent-device.mdx`.
Fast tests (do not widen): `src/agent-device/edge-request-rules.test.ts`, `src/agent-device/edge-restart.test.ts`.

## Setup

1. Connect as the guide says, with `--session rc-s1`; pass `--session` on every command.

## Steps

1. Follow the guide's quick start exactly as written: open, an app, snapshot, close.
2. Session rc-s1: `open --platform ios`; `devices`; `open com.apple.Preferences`; `snapshot`; `screenshot`; `$SL status`.
3. Session rc-s2 at the same time: `open --platform ios --device-mode slim`; try to drive rc-s1's device; close rc-s2.
4. `$SL daemon stop && $SL daemon start`. In rc-s1, `snapshot` every 5 s for up to 3 min. `$SL status`.
5. Kill this home's agent-device daemon (`pgrep -fl "internal/daemon.js --simlock-home=$WORKER"`, not the phones one);
   `snapshot` every 5 s for up to 3 min.
6. Close rc-s1. `$SL list --leases`; look for the session's folder under `$WORKER`.
7. Session rc-s3: `open --platform android`, `open com.android.settings`, `snapshot`; restart the worker as in step 4; `close`; `$SL list --leases`.

## Must see

- Step 1: Every step works as written.
- Step 2: `devices` lists the leased device; `status` shows the lease held under agent-device's id.
- Step 3: Slim in the reply and in `status`; rc-s2 cannot drive rc-s1's device.
- Step 4: `snapshot` recovers (give the seconds); never "does not match tenant/run scope"; the same lease id.
- Step 5: Recovers on the same lease.
- Step 6: The lease ends, the device is deleted, the session folder is gone.
- Step 7: The close after the restart ends the lease.

## Failure

- A guide step that fails as written, no recovery in 3 min, a new lease after recovery, or a lease left after close.
