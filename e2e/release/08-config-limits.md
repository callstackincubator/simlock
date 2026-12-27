# Config keys and limits

Needs: iOS, Android. Docs: `reference/configuration.mdx`, `worker/change-a-setting.mdx`, `reference/errors.mdx`, `reference/events.mdx`.
Fast tests (do not widen): `src/daemon/main.test.ts`, `src/core/config/config.test.ts`, `src/daemon/dispatcher-leases.test.ts`, `src/core/registry-state-db.test.ts`.

## Steps

1. `$SL config get` for `drivers.ios.deviceSet`, `ios.full.bootTimeoutMs`, `android.bootTimeoutMs`
   and `drivers`; then `$SL config` alone.
2. `config set ios.full.bootTimeoutMs 1000`, restart. Lease an iOS kind with no seed yet (`--class tablet`).
   `$SL events --since 5m`; `$SL status`; `$SL doctor`. Lease the same kind again.
3. `config set warmPool.enabled false` and `android.bootTimeoutMs 1000`, restart. Lease Android.
   `pgrep -fl qemu-system` at once, `pgrep -fl emulator` after 30 s (the emulators' shared `netsimd` lives about 15 s longer).
4. Restore both timeouts. `config set lease.requestRetentionMs 30000`, then
   `config set devices.deletedRetentionMs 30000` (it may not be lower), restart. Lease and release
   iOS; `$SL status --json`; leave the worker idle and poll `status --json` for 90 s.

## Must see

- Step 1: Every key answers, defaults included; the dump lists driver defaults.
- Step 2: Both leases exit 1 with `PROVISION_FAILED`; `lease.rejected` has reason `boot-timeout`; no tablet seed or device is left.
- Step 3: `PROVISION_FAILED`, reason `boot-timeout`; no emulator process left.
- Step 4: The device shows as deleted, then is gone from `status` within 90 s.

## Failure

- `No value for <key>` for a documented key, `INTERNAL` or another reason for a timeout, a leftover seed or emulator, or a deleted record that stays.

Restore every key, `devices.deletedRetentionMs` before `lease.requestRetentionMs`, and restart.
