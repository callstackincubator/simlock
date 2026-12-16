# Redroid on Colima

Needs: worker home, Android, Colima with binder (set up as `worker/redroid.mdx` says). Docs: `worker/redroid.mdx`,
`reference/configuration.mdx` ("android.redroid"), `reference/events.mdx`, `reference/cli.mdx` ("simlock component").
Feature: #2041.

## Setup

1. `colima status`, `docker context ls`, and `docker --context colima run --rm alpine:3.20 grep -w binder /proc/filesystems`.
   No Colima, or no binder: BLOCKED, with what is missing.
2. `$SL component list --platform android`: note any `redroid-` image already on the engine (do not remove those).

## Steps

1. `$SL config set android.virtualDevices '["avd","redroid"]'`, `$SL config set android.redroid.context colima`, restart.
   `$SL doctor`; `$SL catalog`; `$SL status`.
2. `$SL lease --platform android --requires redroid --no-wait` with no Redroid image installed (pick an API level no image is for).
3. `$SL component install android redroid-34`; `$SL component list --platform android`.
4. `$SL lease --platform android --requires redroid --os 34 --detach --ttl 10m`, timed. `$SL adb shell getprop ro.build.version.sdk`
   (no `-s`); `$SL adb shell touch /data/local/tmp/m1`; `docker --context colima ps`; `$SL list`. Release.
5. Lease Redroid 34 again; `$SL adb shell ls /data/local/tmp/m1`; release. Then a plain `$SL lease --platform android --detach`
   (no `--requires`): note whether it is an emulator or Redroid; release.
6. `$SL component remove android redroid-34 --yes` while a Redroid lease is held, then after its release.
7. `colima stop`; wait 40 s; `$SL doctor`; `$SL events --since 2m`; lease a plain emulator (`--requires avd`) and release it. `colima start`.

## Must see

- Step 1: No `redroid-` finding in doctor; the catalog lists `redroid` as a tag of this worker.
- Step 2: `RUNTIME_MISSING` naming `redroid-<level>`.
- Step 3: `installed`, then the image is listed with its size.
- Step 4: Granted at `127.0.0.1:<port>`, in seconds; the bare `adb` answers `34`; one container runs while held, none after release.
- Step 5: A fresh `/data` (no `m1`); the plain lease follows the order of `android.virtualDevices` (an emulator first).
- Step 6: `COMPONENT_IN_USE` while held; removed after.
- Step 7: `redroid-engine-unreachable` in doctor and a `driver.backend-rejected` event; emulators still served.

## Failure

- A Redroid lease that leaks a container, a `/data` that survives a lease, emulators lost when the engine stops, or a code unlike the docs.

Restore `android.virtualDevices` and unset `android.redroid.context`, restart. Remove only the images this brief installed.
Leave Colima installed and running with binder.
