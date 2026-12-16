# Android: headless, host GPU, and ATD images

Needs: Android. Docs: `reference/configuration.mdx` ("android.emulator"), `worker/change-a-setting.mdx`,
`troubleshooting/worker.mdx`, `using-devices/lease-a-specific-device.mdx`, `concepts/baselines.mdx`.
Features: #2308 (headless by default), #2309 (host GPU by default), #2305 (no ATD image for an untagged lease).
This brief installs one ATD system image into the SDK and removes it at the end.

## Setup

1. `config get android.emulator.headless` and `config get android.emulator.gpu` with nothing set.
2. Note which Android system images are installed (`$SL catalog`, `$SL component list --platform android`).
   With no `aosp_atd` image installed: install one with the SDK's `sdkmanager`
   (`system-images;android-<N>;aosp_atd;arm64-v8a`), where `<N>` is above every installed `google_apis` level if
   `sdkmanager --list` offers one (the trap of #2305), else the newest installed level. Restart. Note which you installed.

## Steps

1. `$SL lease --platform android --detach --ttl 10m`. While held: `ps -o args= -p <emulator pid of that serial>`
   (find it with `pgrep -fl emulator`); `osascript -e 'tell application "System Events" to get name of every process whose visible is true'`;
   `$SL doctor`; `$SL events --since 10m`. Release.
2. `config set android.emulator.headless false`, restart; lease the same kind; the same `ps` and window check. Release.
   Unset the key, restart.
3. `config set android.emulator.gpu auto`, restart; `$SL doctor`; unset it, restart.
4. Lease with `--image-tag aosp_atd --os <N>`, once with no tag, and once with no tag and `--os <N>`;
   `$SL adb -s <serial> shell getprop ro.product.name` and `ro.build.version.sdk` for each. Release each.

## Must see

- Setup 1: `true` and `host-if-usable`.
- Step 1: The emulator runs with `-no-window` and `-gpu host` on this Mac (it has a GPU); no emulator window;
  doctor prints no `host-gpu-not-usable`.
- Step 2: The kind's seed is made again once; the emulator has a window and no `-no-window`.
- Step 3: Doctor still passes; no `host-gpu-not-usable` (the warning only shows under the default).
- Step 4: The tagged lease is an ATD device. Neither untagged lease is: the plain one gets a `google_apis` image
  (at a lower level when `<N>` has only ATD), and the one with `--os <N>` gets `google_apis` or a documented refusal, never ATD.

## Failure

- A window with nothing set, software GPU on this Mac with nothing set, or an ATD device for an untagged lease.

Every key unset. Uninstall the ATD image this brief installed (`sdkmanager --uninstall`), restart.
