# Android lease, use, release, seed

Needs: Android. Docs: `getting-started/first-lease.mdx`, `reference/cli.mdx` ("simlock seed"), `reference/events.mdx`.
Fast tests (do not widen): `src/drivers/android/index.test.ts`, `src/drivers/android/prerequisites.test.ts`.

## Steps

1. `$SL doctor` and `$SL status --json`: note the Android checks and the emulator version.
2. `$SL lease --platform android --detach --ttl 10m --label rc-android`. Note the serial and the time to grant.
3. `$SL adb -s <serial> shell getprop sys.boot_completed`; `$SL adb -s <serial> shell touch /sdcard/m1`.
4. `$SL adb -s <serial> emu avd snapshot list`, then `... emu avd snapshot save x`; `$SL adb -s emulator-5999 shell true`.
5. Release. Lease again; `$SL adb -s <new serial> shell ls /sdcard/m1`; `$SL events --since 10m`. Release.
6. `$SL seed android "<a model the catalog lists>"`.
7. After the releases, poll `$SL adb devices` for 90 s.

## Must see

- Step 1: Android available; every Android check passes on this machine's emulator.
- Step 2: A grant with the label in `$SL list`.
- Step 3: `1`.
- Step 4: `snapshot list` runs; `snapshot save` and the other serial are refused by Simlock.
- Step 5: No `/sdcard/m1`; the second grant is faster than a cold boot; `seed.settle-*` events as `events.mdx` describes.
- Step 6: Success, or says the seed is already settled.
- Step 7: No emulator from this scenario is left.

## Failure

- Android off on this machine's emulator, a refusal that reached the emulator, or a leftover emulator.
