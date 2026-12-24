# Device backends

Needs: iOS, Android with an installed image. Redroid's steps need a container engine, the phone steps an attached phone: without one, mark those lines BLOCKED and go on. Docs: `worker/redroid.mdx`, `worker/enrol-phones.mdx`, `using-devices/lease-a-specific-device.mdx`, `using-devices/lease-a-phone.mdx`, `reference/configuration.mdx`, `worker/free-disk.mdx`.
Fast tests (do not widen): `src/daemon/platform-backends.test.ts`, `src/backend-names.repo.test.ts`, `src/core/registry-state-db.test.ts`, `src/core/doctor-backend-tags.test.ts`.

## Setup

1. `$WORKER` serves iOS and Android with `ios.virtualDevices` and `android.virtualDevices` unset. Save `$SL doctor`.
   `$OLD` is `$RUN/old/node_modules/.bin/simlock`, which brief 01 installed; without it,
   `npm install --prefix $RUN/old simlock@$PREVIOUS` from /tmp.
2. `~/.simlock-rc-old` does not exist yet; else BLOCKED: it is not this run's, so leave it alone.
3. From the checkout: `ls src/drivers/ios/backends src/drivers/android/backends`.

## Steps

1. In a home of its own (`SIMLOCK_HOME=~/.simlock-rc-old`, short for its socket's sake, its `http.port` 4722 and `drivers.android.adbServerPort` 5049):
   stop `$WORKER`'s daemon, then with `$OLD` start, enrol each attached phone
   (`device add ...`), and hold one iOS and one Android lease
   (`--detach --ttl 30m`, each with an `--agent-id` of its own: one requester holds one lease). Save `status --json`. `$OLD daemon stop`, then `$SL daemon start` on that home and
   `$SL status --json`. Release both, `$SL lease --platform ios --requires simctl --detach`, release.
   Remove the phones, then `$SL nuke --delete-devices --yes` and `$SL daemon stop` on that home,
   and remove it. Start `$WORKER`'s daemon again and enrol the phones there (a phone belongs to one home at a time).
2. `$SL lease --platform ios --requires simctl --agent-id rc-ios --detach` and `$SL lease --platform android --requires avd --agent-id rc-android --detach`;
   `$SL status --json`; `$SL catalog --json`. Release both.
3. `$SL lease --platform ios --image-tag google_apis --detach`; `$SL lease --platform ios --physical --requires devicectl --detach`;
   `$SL lease --platform android --physical --requires adb --detach`.
4. `config set ios.virtualDevices '["simctl"]'`, restart, lease and release iOS. Then try
   `config set ios.virtualDevices` with `'"no"'`, `'[]'` and `'["avd"]'`.
5. `config set ios.virtualDevices false` and `config set tags '["simctl"]'`, restart.
   `$SL lease --platform ios --requires simctl --detach`; `$SL doctor`; lease and release an iPhone with `--physical`.
   Restore both keys.
6. `$SL daemon stop`. With the SDK's `avdmanager` and `ANDROID_AVD_HOME` set to `$WORKER/devices/android`, create an AVD
   `simlock-orphan-18` from an installed image; if one is there already, stop and report it, and skip step 9's delete. `config set android.virtualDevices '["redroid"]'`, `$SL daemon start`,
   `$SL doctor`, `$SL component list`, `$SL catalog --json`. Lease and release an Android phone with `--physical`.
7. With the engine up and `redroid-34` installed (`$SL component install android redroid-34`): lease and release
   Android with no `--requires`, then with `--requires avd`. Then `config set android.virtualDevices '["avd","redroid"]'`,
   restart, and lease and release once with `--requires avd` and once with `--requires redroid`.
8. If `android.redroid.host` is set, stop the daemon, delete the key from `$WORKER/config.json` and start it again: no
   command removes a key, and a host and a context together are refused. Then
   `config set android.virtualDevices '["avd","redroid"]'` and `android.redroid.context simlock-no-such-context`, restart. `$SL events --since 5m`;
   lease and release Android with `--requires avd`, and a phone with `--physical`.
9. Delete `simlock-orphan-18` with `avdmanager` as step 6 made it, never with `--purge-orphans`, which takes every orphan.
   Restore every key, restart. Remove the phones this brief enrolled, then `$SL doctor`.
10. From the checkout: `pnpm exec vitest run --project unit src/daemon/platform-backends.test.ts src/backend-names.repo.test.ts`
    and `pnpm exec vitest run --project unit backend-contract`.

## Must see

- Setup 3: `simctl` and `devicectl`; `avd`, `redroid` and `adb`; nothing else.
- Step 1: Before the update the simulator has no `backend`; if the emulator or a phone has one already, its row proves no migration, so mark it BLOCKED. The same devices and leases after the update, now with `backend`: `simctl` on the simulator, `avd` on the
  emulator, `devicectl` and `adb` on the phones. The last lease is granted.
- Step 2: Both granted, with `simctl` and `avd` as `backend` in the grant and in `status`; the catalog's virtual tags hold the same ids.
- Step 3: `ios lease requests do not take an image tag on simctl`; `CAPABILITY_MISSING` for `devicectl` and for `adb`
  with a phone of that platform enrolled, else `UNKNOWN_MODEL`.
- Step 4: The list serves what the default serves. Each bad value is refused, naming what the key takes.
- Step 5: `CAPABILITY_MISSING`; doctor's `tag-names-absent-backend` names `simctl` and says to turn on `ios.virtualDevices` or remove the tag; the iPhone is leased.
- Step 6: Doctor reports the AVD as `orphan-device` and it is still on disk; the SDK images are still listed as components;
  the catalog has no `avd` tag; the phone is leased.
- Step 7: The first lease is a Redroid device, `--requires avd` alone is `CAPABILITY_MISSING`, and with both listed each lease gets the backend it names.
- Step 8: `driver.backend-rejected` with `platform` `android` and `backend` `redroid`; the emulator and the phone are leased all the same.
- Step 9: The orphan is gone and doctor reads as it did in the setup.
- Step 10: Every test passes.

## Failure

- A device or lease lost by the update, a record with no `backend`, a phone lost with the virtual devices, an orphan deleted by the worker, or `INTERNAL`.
