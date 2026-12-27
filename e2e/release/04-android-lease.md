# Android lease, use, release, seed

Needs: Android. Docs: `getting-started/first-lease.mdx`, `reference/cli.mdx` ("simlock seed"), `reference/events.mdx`.
Fast tests (do not widen): `src/drivers/android/index.test.ts`, `src/drivers/android/prerequisites.test.ts`.

## Steps

1. `$SL doctor` and `$SL status --json`: note the Android checks and the emulator version.
2. `$SL lease --platform android --detach --ttl 10m --label rc-android`. Note the serial and the time to grant.
3. `$SL adb -s <serial> shell getprop sys.boot_completed`; `$SL adb -s <serial> shell touch /sdcard/m1`.
4. `$SL adb -s <serial> emu avd snapshot list`, then `... emu avd snapshot save x`; with an agent token's own lease,
   `$SL --url http://127.0.0.1:4721 --token-file <file> adb --lease <id> -s emulator-5999 shell true`.
5. Release. Lease again; `$SL adb -s <new serial> shell ls /sdcard/m1`; `$SL events --since 10m`. Release.
6. `$SL seed android "<a model the catalog lists>"`.
7. After the releases, poll `$SL adb devices` for 90 s.
8. An image for another CPU, in a home of its own (`SIMLOCK_HOME=~/.simlock-rc-abi`, which does not exist yet; else BLOCKED; `http.port` 4725,
   `drivers.android.adbServerPort` 5069). Stop `$WORKER`'s daemon. `$SDK` is `$WORK/sdk`: clone into it `cmdline-tools`, `licenses`, `platform-tools` and `emulator` of the real SDK
   with `cp -cR`, and from an installed image only `source.properties` and `package.xml` into `system-images/android-34/google_apis/x86_64/`
   (`arm64-v8a` on an Intel Mac), with the API level, extension level (7 for API 34), ABI and path in both changed to match.
   Set `ANDROID_HOME=$SDK` on every `$SL` call of this step, and `downloads.acceptAndroidLicenses true`; start the daemon.
   `$SL component list`; `$SL catalog --json`; `$SL lease --platform android --device "Pixel 8" --os 34 --detach`, then the same with
   `--allow-download` (needs 8 GiB above the 25 GiB floor); `$SL adb -s <serial> shell getprop ro.product.cpu.abi`; `ls $SDK/system-images/android-34/google_apis`. Release,
   `$SL nuke --delete-devices --yes`, `$SL daemon stop`; remove the home and `$SDK`; start `$WORKER`'s daemon again.

## Must see

- Step 1: Android available; every Android check passes on this machine's emulator.
- Step 2: A grant with the label in `$SL list --leases`.
- Step 3: `1`.
- Step 4: `snapshot list` runs; `snapshot save` and the other serial are refused by Simlock.
- Step 5: No `/sdcard/m1`; the second grant is faster than a cold boot; `seed.settle-*` events as `events.mdx` describes.
- Step 6: Success, or says the seed is already settled.
- Step 7: No emulator from this scenario is left.
- Step 8: The image is in `component list` and not in the catalog. The first lease is refused `RUNTIME_MISSING`, says that the installed image is for another CPU,
  and starts no emulator. The second downloads the image for this machine's CPU and is granted; the ABI is this machine's.

## Failure

- Android off on this machine's emulator, a refusal that reached the emulator, an emulator started from another CPU's image, or a leftover emulator.
