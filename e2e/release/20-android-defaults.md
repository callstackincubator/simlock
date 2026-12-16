# Android: headless, host GPU, and ATD images

Needs: Android. Docs: `reference/configuration.mdx` ("android.emulator"), `worker/change-a-setting.mdx`,
`troubleshooting/worker.mdx`, `using-devices/lease-a-specific-device.mdx`, `concepts/baselines.mdx`.
Features: #2308 (headless by default), #2309 (host GPU by default), #2305 (no ATD image for an untagged lease).

## Setup

1. `config get android.emulator.headless` and `config get android.emulator.gpu` with nothing set.
2. Note which Android system images are installed (`$SL catalog`, `$SL component list --platform android`) and
   whether any has an `atd` tag. Install nothing.

## Steps

1. `$SL lease --platform android --detach --ttl 10m`. While held: `ps -o args= -p <emulator pid of that serial>`
   (find it with `pgrep -fl emulator`); `osascript -e 'tell application "System Events" to get name of every process whose visible is true'`;
   `$SL doctor`; `$SL events --since 10m`. Release.
2. `config set android.emulator.headless false`, restart; lease the same kind; the same `ps` and window check. Release.
   Unset the key, restart.
3. `config set android.emulator.gpu auto`, restart; `$SL doctor`; unset it, restart.
4. ATD installed: lease with `--image-tag aosp_atd` and once with no tag; `$SL adb -s <serial> shell getprop ro.product.name`
   for each. No ATD installed: lease with `--image-tag aosp_atd --no-wait` only.

## Must see

- Setup 1: `true` and `host-if-usable`.
- Step 1: The emulator runs with `-no-window` and `-gpu host` on this Mac (it has a GPU); no emulator window;
  doctor prints no `host-gpu-not-usable`.
- Step 2: The kind's seed is made again once; the emulator has a window and no `-no-window`.
- Step 3: Doctor still passes; no `host-gpu-not-usable` (the warning only shows under the default).
- Step 4: With ATD: the tagged lease is an ATD image, the untagged one is not. Without: `RUNTIME_MISSING`, exit 12,
  naming the tag. Report which case ran.

## Failure

- A window with nothing set, software GPU on this Mac with nothing set, or an ATD device for an untagged lease.

Every key unset, restart.
